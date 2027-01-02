import { existsSync } from "node:fs";
import { createAppAgentRelay } from "./app-surface/relay.ts";
import { pollUpdateHoldOpen, type HostUpdateHold } from "@cairn/contract/host-state-list";
import { openAppSurfaceStore } from "./app-surface/store.ts";
import { mountAppSurface } from "./app-surface/http.ts";
import { createCorpusApprovalWriter } from "@cairn/connector/corpus-approval";
import type { CorpusToolsReport } from "@cairn/contract";
import type { AgentPaidModelReadActionPayload, AgentPaidModelReadResult } from "@cairn/contract/fleet";
import { herdrAgentKindFor, LANE_MODEL_SETTINGS_FILE_NAME, MODEL_SWITCH_NOTICES, modelSwitchTarget, REVIEW_MODEL_SETTINGS_FILE_NAME, SUPPORTED_AGENT_KINDS } from "@cairn/contract";
import { readReviewGatewayModels } from "@cairn/connector/yo-adapter";
import { createReviewModelSettings } from "./review-model-settings.ts";
import { reviewModelSettingsDisposition } from "./review-model-settings-socket.ts";
import { createLaneModelSettings } from "./lane-model-settings.ts";
import { laneModelSettingsDisposition } from "./lane-model-settings-socket.ts";
import { RevocationStateUnsupportedVersionError } from "@cairn/contract/fleet-revocation";
import { createTransportReports } from "./transport-reports.ts";
import { EventLoopWatcher } from "./event-loop-watch.ts";
import { emitEventLoopLag } from "./telemetry.ts";
import { createRailGroupsDisposition } from "./rail-groups.ts";
import { GitHubAccessRoutes, readOwnerAccess, readReadyOwners } from "./github-access.ts";
import { LinearConnectionRoutes } from "./linear-connections-route.ts";
import { PULL_REQUEST_READ_DEADLINE_MS } from "@cairn/contract";
import { GitHubAppRoutes, installedCheckRepositories, storedCheckAppId } from "./github-app.ts";
import { createCommitLookUp } from "./github-commit-lookup.ts";
import { createPullRequestLookUp } from "./github-pull-request-lookup.ts";
import { allowsRepository } from "./tracked-work-read.ts";
import { createMergedPullRequestsRead } from "./merged-pull-requests.ts";
import { githubAccessVault, githubAppsProbeVault, githubAppsVault, githubWorkflowAppsProbeVault, githubWorkflowAppsVault, linearConnectionsVault, linearWebhooksVault, type CredentialVault } from "./credential-vault.ts";
import { createFleetHealthReader, fleetLaneCredentials, fleetReviewCredentials } from "./fleet-health.ts";
import { BulkMoves, managedStartRefusal } from "./bulk-moves.ts";
import { agentKindForSnapshot } from "./feed/mapping.ts";
import { LaneReservations, ReservationRefused, type ReservationPolicy } from "./spawn/reservations.ts";
import type { LaunchTarget } from "./spawn/launches.ts";
import { readRecentLaneHistory } from "./recent-lanes.ts";
import { createSpawnProfileReader, createAgentProfileStore, type ReadSpawnProfile } from "./connector-uplink/agent-profile.ts";
import { SpawnRelay } from "./spawn-relay.ts";
import { fleetMachines } from "./spawn-relay-fleet.ts";
import { HostUpdateNotice } from "./host-update-notice.ts";
import { effectiveFleetRole, LANE_PROFILE_SUBPROTOCOL, machineNameSchema, type AgentConfigHead, type PaneOccupancyActionResult, type UsageSnapshot } from "@cairn/contract/fleet";
import { createMuseUsage } from "./connector-uplink/muse-usage.ts";
import { createGeminiUsage } from "./connector-uplink/gemini-usage.ts";
import { ProviderUsageReadings } from "./connector-uplink/provider-usage.ts";
import { createGatewayAccountRefusal, createGatewayStartRefusal, createPaidKeyRefusal } from "./gateway-accounts.ts";
import { AgentProfileRoutes, profileStoreSeparation } from "./agent-profile.ts";
import { createJoinAdmitter } from "./connector-uplink/join-admission.ts";
import { createSelfRevokeHandler } from "./connector-uplink/self-revoke.ts";
import { ExactReloadConfigError, verifyReloadConfigDigest } from "./connector-uplink/registry-reload-report.ts";
import { FleetDefaultsSource } from "./fleet-defaults.ts";
import { configuredPageOrigin, configuredPublicBrowserOrigin, resolveFleetDefaultsSourcePath } from "@cairn/contract/config";
import { hostInstallMode, installLockDiagnosticPaths } from "@cairn/contract/install-config";
import { SERVER_LOCK_COMMAND } from "@cairn/host-service";
import { readMoveRefusal } from "@cairn/contract/host-record";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isLiveOperator } from "./access/index.ts";
import { createHostMoveRoute } from "./host-move.ts";
import { createMovePipe } from "./move-pipe.ts";
import { createLiftedStopsRoute, liftedStopsDisposition, mayReadLiftedStops, WaitingPullRequests } from "./lifted-stops-route.ts";
import { LiftedStopStore } from "./lifted-stops.ts";
import { KeptReads } from "./operator-lookup.ts";
import { createReadPullNow, type PullDesignDecisionReader } from "./tracked-work-read-pull.ts";
import { createMoveRecordRoute, moveQuestionPending } from "./move-record-route.ts";
import { memberReviewRoundPort, ReviewLookupUnavailable, selectReviewMembers } from "./operator-review-round.ts";
import { createRulingWorkClosed, operatorRulingDisposition } from "./operator-rulings-handler.ts";
import { ResetNews, type ResetAccountSample } from "./reset-news.ts";
import { directorInboxDisposition } from "./director-inbox.ts";
import { designDecisionDisposition } from "./design-decisions.ts";
import { designDecisionCompliance } from "./design-decision-compliance.ts";
import { designDecisionNotices } from "./design-decision-notices.ts";
import { crewNoticeTargets, sendDecisionStartNotice, type CrewNoticeSubject } from "./crew-notice.ts";
import { designDecisionReadings } from "./design-decision-readings-store.ts";
import { readDesignDecisionsInForce } from "./design-decision-store.ts";
import { receiptCheckDisposition } from "./receipt-check.ts";
import { createWorkflowChangeLookUp } from "./workflow-change-view.ts";
import { composeWorkflowChanges } from "./workflow-press-compose.ts";
import { workflowChangeDisposition } from "./workflow-changes.ts";
import { PullRequestAgents, roleOf } from "./pull-request-agents.ts";
import { boardRestReason, startAgentRests } from "./agent-rests.ts";
import { createOpenPullRequestFind, pullRequestFindDisposition } from "./pull-request-head.ts";
import { APP_SURFACE_SQLITE_SUFFIX, DIRECTOR_INBOX_SUFFIX, PULL_REQUEST_AGENTS_SUFFIX, RESET_NEWS_SUFFIX } from "@cairn/contract/host-state-list";
import { directorStartupAsksDisposition } from "./director-startup-asks.ts";
import { GatewayRefusalAlerts, judgeByHostRecord } from "./gateway-refusal-alerts.ts";
import { startRoleFaultAlerts, type RoleFaultAlerts } from "./role-fault-alerts.ts";
import { isKnownStartupScreen, startupAsksFor, type StartupAsks } from "./router/startup-asks.ts";
import { checkNamedDirector } from "./named-director.ts";
import { askOwner, openTicketAsks, operatorAskDisposition, readStoredDirectorDesignation, ticketAskStates, type DirectorDesignation } from "./operator-asks.ts";
import { createAgentRolesDisposition, createRoleGuideNotifier, SenderIdentityStore, resumeRolesLookup, storedRoleLookup, type AgentRoleRef, type RoleGuideNotifier } from "./sender-identity.ts";
import { ASK_IMAGE_ID, SentImageStore } from "./sent-images.ts";
import { TerminalProtection, TerminalRecord } from "./terminal-record.ts";
import { createTerminalOperator } from "./terminal-operator.ts";
import { createAskRuns } from "./ask-run.ts";
import { createMachineUpdates, type MachineUpdates, updateHoldReader } from "./machine-update.ts";
import { directorMachines } from "./director-machines.ts";
import { fleetDisks } from "./fleet-disks.ts";
import { createTerminalView } from "./terminal-view.ts";
import { TurnCheckpointStore } from "./feed/turn-checkpoint.ts";
import { MachineReports } from "./machine-reports.ts";
import { hostUpdate, updateCommands } from "./update-command.ts";
import { ProvenBuilds } from "./proven-build.ts";
import { SessionTicketStore } from "./session-ticket-store.ts";
import { ReadinessStartStore, resumeTicketLookup } from "./readiness-start-store.ts";
import { VerificationPacketsStore } from "./verification-packets-store.ts";
import { ReadinessOpenPullsStore } from "./readiness-open-pulls-store.ts";
import { ReadinessOpenPullsLoop } from "./readiness-open-pulls.ts";
import type { ReadPullNow } from "./tracked-work-read-pull.ts";
import { createStartJudge } from "./tracked-work-judge-start.ts";
import type { TrackedWorkAccess } from "./tracked-work-read.ts";
import { askAnswerDelivery, directorNoticeTarget } from "./operator-ask-delivery.ts";
import { dailyReviewLine } from "./daily-review-line.ts";
import { directorInboxWake } from "./director-inbox-wake.ts";
import { apiErrorRetries, observeQuestionAnswers, type ApiErrorRetries } from "./api-error-retries.ts";
import type { HostReviewRead } from "./host-review-reads.ts";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import {
  DEFAULT_CONNECTOR_PROCESS_TABLE_MAX_BUFFER_BYTES,
  DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS,
  DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_TIMEOUT_MILLISECONDS,
  resolveFleetStateLockPaths,
  resolveFleetStatePath,
  resolveArchitectureStorePath,
  resolveMachineReportsPath,
  resolveProvenBuildsPath,
  resolveDispatchRosterPath,
  HERDR_DEFAULT_SESSION_LABEL,
  getProviderUsageSource,
  type CairnConfig, type CairnConfigInput,
  type ConfigEnvironment,
} from "@cairn/contract/config";
import { DEFAULT_LOW_DISK_LIMIT, supportedAgentKindFor, LOCAL_SIGN_IN_FILE_NAME, PERSON_CHECK_FILE_NAME, fleetParentRefFromWire, fleetParentRefKey, isGroupLeader, REVIEW_ROUND_DEADLINE_MS, stableAgentRef, UPDATE_RUNNING_CLOSE, type AgentRole, type AgentStateMessage, type PromptSender, type SessionPromptMessage, PINNED_PANE_SIZE } from "@cairn/contract";
import { hostJoinDestination } from "@cairn/contract/fleet";
import {
  ActiveRunReader,
  activeRunDirectory,
  AgentIdentityCache,
  AgentParentLinks,
  ClaudeSessionStatusReader,
  DispatchRosterReader,
  LaneTicketReader,
  claudeSessionStatusReaderFor,
  claudePermissionModeReaderFromConfig,
  createPaneReaders,
  stampAgentReadings,
  type AgentReadings,
  machineLoadSampler,
  mergeDispatchRoster,
  resolveAgentIdentitiesPath,
  resolveAgentParentLinksPath,
  resolveClaudeHome,
  stampFeedEvent,
  museSessionStateOf,
  withMuseSession,
  type MuseSessionState,
  stampLaneTickets,
  stampGeminiRoute,
  AgentProcessReader,
  readPosixProcessStartedAtMs,
  readWindowsProcessStartedAtMs,
  readWindowsProcessTable,
} from "@cairn/connector";
import { GatewayPause } from "./gateway-pause.ts";
import { gatewayPauseDisposition } from "./gateway-pause-request.ts";
import { gatewayMoveAgentsDisposition } from "./gateway-move-agents.ts";
import { readEndedMoveSync, readGatewaysMovingSync, readGatewayWritesPaused, readRunningMoveSync } from "@cairn/contract/host-record";
import { composeGatewayKeys, watchGatewayKeyReadiness } from "./gateway-keys/compose.ts";
import { createProviderAccountsDispatch, PROVIDER_ACCOUNTS_DEADLINE_MILLISECONDS } from "./provider-accounts.ts";
import { createProviderEndpointsDispatch } from "./provider-endpoints.ts";
import { createProviderKeysDispatch } from "./provider-keys.ts";
import { directorGatewayDisposition } from "./director-gateway.ts";
import { createBoardOrchestratorRoleHandler, directorRoleDisposition, directorStarts, operatorStartRole } from "./director-role.ts";
import { crewHolders, directorCrewDisposition } from "./director-crew.ts";
import { repositoryLinkDisposition } from "./repository-link.ts";
import { storedRepositoryNames } from "./repository-names.ts";
import { knownCrewRepositories } from "./crew-repositories.ts";
import { composeGatewayCleanupStatus } from "./gateway-keys/status.ts";
import { githubMapSource } from "./architecture-map-source.ts";
import { RepositoryMaps } from "./architecture-maps.ts";
import { OnboardingStarts, type OnboardingStartsOptions } from "./architecture-onboarding.ts";
import { ArchitectureStore, seedRepositories, startSightings } from "./architecture-store.ts";
import { balancerMachines } from "./balancer-machines.ts";
import { composeFleetModelGateway, createGatewayRecord, gatewayRecordMachine, secureFleetGatewayCaDirectory } from "./fleet-model-gateway.ts";
import {
  AppliedPaneGeometry,
  Deadline,
  monotonicNowMs,
  type HerdrSocketFeedSourceOptions,
  type MonotonicClock,
} from "@cairn/herdr-client";
import {
  HerdrDaemonClient,
  HerdrPaneObserver,
} from "./daemon/index.ts";
import {
  FeedConsumer,
  HerdrSocketFeedSource,
  LaunchRecordStore,
  type AgentLaunchRecord,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
  type RawFeedEvent,
} from "./feed/index.ts";
import { countLiveLanes, laneLoadAllowsStart, readFleetOccupancy, type FleetOccupancyReport } from "./feed/lane-counts.ts";
import { GitHubActionsActivity } from "./github-actions.ts";
import { mergeSwitchTarget } from "./pull-request-merge-check.ts";
import { createTrackedWorkDispositions } from "./tracked-work-read.ts";
import { fleetReader, orchestratorIdle, stampCheck } from "./tracked-work-owners.ts";
import { GitHubMergeReader } from "./tracked-work-github.ts";
import { SETTINGS_REFRESH_INTERVAL_SECONDS } from "./tracked-work-linear-connections.ts";
import { sessionTokensAsker, type BuildTokenSources } from "./tracked-work-build-tokens.ts";
import { startTrackedWork } from "./tracked-work-refresh.ts";
import { stalledReader, type BoardPassReaders } from "./tracked-work-board-pass.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";
import { LinearQuota } from "./tracked-work-linear-quota.ts";
import { QuestionAnswerHandler, QuestionIdentityTracker } from "./answer/index.ts";
import { createRemoteAnswerPort } from "./answer/remote-port.ts";
import { LeaseRegistry, type LeaseTransitionEvent } from "./lease/index.ts";
import {
  MachineAuthorityRegistry,
  type AuthorityDispatcherPort,
} from "./connector-uplink/machine-authority.ts";
import { SessionInputHandler, type DaemonInputPort, type InputAdmissionValidator, type PaneObserver } from "./input/index.ts";
import { createNodeRoutedPaneObserver } from "./input/node-routed-observer.ts";
import { occupiedLineReason } from "./input/occupied-line.ts";
import { feedSessionActivity } from "./input/session-activity.ts";
import {
  RemotePaneObserver,
  type RemotePaneReadDispatcher,
} from "./input/remote-observer.ts";
import { createRemoteInputPort, inputCallDeadlineMs } from "./input/remote-port.ts";
import { SessionKillHandler } from "./kill/index.ts";
import { RemoteKillPort } from "./kill/remote-port.ts";
import { RemoteKillObservationPort } from "./kill/observation-port.ts";
import { agentCliRefusalLine, SpawnHandler, unqualifiedRouteReason, type SpawnDirectoryResolver } from "./spawn/index.ts";
import { checkWaitingLaunchPane, RemoteSpawnPort, remoteSpawnOwnershipLifetimeMs } from "./spawn/remote-port.ts";
import {
  createRemoteDirectoryListing,
  createRemoteDirectoryResolver,
  type RemoteDirectoryResolver,
  type DirectoryListingPort,
  type DirectoryResolverPort,
} from "./directory/index.ts";
import { PaneRecentReader } from "./pane-recent/index.ts";
import { SessionListReader } from "./session-list/index.ts";
import { agentCommandDisposition } from "./agent-command.ts";
import { agentMessageDisposition, fleetAgentsDisposition, hiddenPanes, mayStillType, orchestratorWakeRecipients, postHostNotice, reportInbox, routeHeldMessage } from "./agent-message.ts";
import { agentCompactDisposition, CompactPresses } from "./compact-press.ts";
import { agentRestartsDisposition } from "./agent-restarts.ts";
import { laneCopiesDisposition } from "./lane-copies-read.ts";
import { SessionTranscriptReader } from "./transcript/index.ts";
import { createGlossary } from "./glossary/index.ts";
import { codexGlossaryModel } from "./glossary/codex-model.ts";
import { authoringFolderFor, createConfiguredCorpusReader, type CorpusReaderPort } from "./corpus/index.ts";
import { CorpusPublicationStore } from "./corpus-publication/store.ts";
import {
  FeedLeaseRouterController,
  MessageRouter,
  type FeedLeaseRouterControllerOptions,
  type RouterHandlerContext,
} from "./router/index.ts";
import { directorPaneSizeDisposition, operatorPaneSizeDisposition, PaneResizeHandler, PaneSizeReconciler, PinnedSizes, type PaneSizeReconcilerOptions } from "./resize/index.ts";
import { AgentForgetHandler } from "./forget/index.ts";
import { AgentRenameHandler } from "./rename/index.ts";
import { AgentParentHandler } from "./parent/index.ts";
import { AgentTicketHandler } from "./ticket/index.ts";
import { AgentRestartHandler, type RestartHandlerOptions } from "./restart/index.ts";
import { PRODUCT_NAME, RESTART_WRAP_UP_WAIT_MS } from "@cairn/contract/config-values";
import { RemoteRestartPort } from "./restart/remote-port.ts";
import { CorpusWriteHandler } from "./corpus-write/index.ts";
import { CorpusReadRouter } from "./corpus-read/index.ts";
import { CorpusApprovalHandler, type LocalCorpusApproval } from "./corpus-approval/index.ts";
import { CorpusInboxHandler } from "./corpus-inbox/index.ts";
import {
  UnavailablePaneSourceProvider,
  type PaneSourceProvider,
} from "./attach/pane-sources.ts";
import { serveBrowserSocket, startSidecar, type SidecarHandle, type StartSidecarOptions } from "./sidecar.ts";
import { drainRouterThenReports, drainWithin, SIDECAR_DRAIN_MS, type ShutdownTimer } from "./shutdown.ts";
import { ConnectorUplinkServer, type ConnectorUplinkServerOptions, type UplinkLane } from "./connector-uplink/server.ts";
import { reportReviewCapacity } from "./connector-uplink/review-capacity.ts";
import { LaneFinishedNotices } from "./router/lane-finished-notices.ts";
import { startReviewStamps, type TicketStamps } from "./tracked-work-review-stamp.ts";
import { confirmedPrStatus } from "./tracked-work-pr-status.ts";
import { PR_STATUS_MAX_AGE_MS } from "./tracked-work-limits.ts";
import { LaneAutoClose } from "./router/lane-auto-close.ts";
import { NOTICE_SENDER, ReportAttemptSource, ReportPrompts } from "./router/report-prompts.ts";
import { laneMessages, openAgentMessages } from "./agent-message-delivery.ts";
import { PendingJoinStore, type PendingJoinSource, type JoinClock } from "./connector-uplink/pending-joins.ts";
import { deriveHarnessStatuses, type HarnessStatusField } from "./harness-status.ts";
import { harnessSuccessors, type HarnessSuccessor } from "./harness-successors.ts";
import { previousConversationDisposition } from "./previous-conversation.ts";
import { startAgentConfigHeadPoll } from "./agent-config-head.ts";
import { withCurrentFenceReadiness, type FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import {
  MemoryRevocationStore,
  RevocableMachineRegistry,
  type MachineAdmission,
  type MachineCredentialVerifier,
  type RevocationStore,
} from "./connector-uplink/registry.ts";
import {
  DurableRevocationStore,
  RevocationStateIndeterminateError,
} from "./connector-uplink/revocation-store.ts";
import {
  MachineRegistryReloader,
  readMachineRegistryCredential,
  type FleetReloadEffects,
  type FleetReloadOutcome,
  type MachineRegistryRow,
} from "./connector-uplink/registry-reload.ts";

export type ComposeSidecarOptions = Readonly<{
  laneTemplatesPath?: StartSidecarOptions["laneTemplatesPath"];
  paneSources?: PaneSourceProvider;
  /**
   * Feed sources for machines that reach the sidecar over their own connector leg (task 2.10).
   * They join this machine's own daemon source, whose fleet metadata uses the connector's roster
   * merger so local and remote rows follow the same grouping rules.
   */
  feedSources?: readonly DaemonFeedSource[];
  daemonClient?: HerdrDaemonClient;
  /** Extra argv handed to every started agent; the smoke uses it to pin codex to a read-only sandbox. */
  agentArgs?: readonly string[];
  /**
   * Stands in for the durable store. The durable store's own crash behaviour is proven directly in
   * its tests; composition needs a store it can hold mid-commit to prove the admission gate, and an
   * injected store owns no lock file.
   */
  revocationStore?: RevocationStore;
  /** Admits director and orchestrator rows; no caller sets it until CAI-4953. */
  allowManagementRoles?: boolean;
  /** Where composition reports, so a test can read the recovery step an unreadable state logs. */
  onDiagnostic?: (message: unknown) => void;
  feedTimer?: HerdrSocketFeedSourceOptions["timer"];
  /** Replaces the reader of this machine's Claude session files; "none" composes a machine without one. */
  localClaudeSessionStatus?: ClaudeSessionStatusReader | "none";
  fenceReadinessTimer?: FenceReadinessTimer | undefined;
  fenceReadinessClock?: MonotonicClock | undefined;
  joinClock?: JoinClock;
  resetNewsIO?: (Pick<ConstructorParameters<typeof ResetNews>[0], "now" | "fetch"> & {
    schedule?: (run: () => Promise<void>, delay: number) => ReturnType<typeof setTimeout> | undefined;
  }) | undefined;
  seenAgentsClock?: () => number;
  /** A local Access key set, so a smoke can sign an operator session; production fetches Cloudflare's. */
  accessKeySet?: StartSidecarOptions["accessKeySet"];
  profileSeparation?: () => Promise<"isolated" | "accepted-gap">;
  profileEnvironment?: NodeJS.ProcessEnv;
  /** Locates the state home for the model-gateway and vault folders (override in tests to use a temp folder). Defaults to process.env. */
  stateEnvironment?: ConfigEnvironment;
  /** This machine's number in the host record, served on the join page. */
  hostNumber?: number;
  /** When the host record named this machine, for the notice about a machine that stopped as host. */
  hostSince?: string;
  /** This release's build, named to a connector on another protocol version; absent reads as unknown. */
  releaseBuild?: string;
  updateHold?: HostUpdateHold;
  /** Where that build's installer bundle is downloaded from; without it no machine gets an update command. */
  bootstrapUrl?: string | undefined;
  /** The release's own commit count; without it no proven build is offered. */
  commitCount?: number | undefined;
  /** Overrides the requests for proof files. */
  buildsRequest?: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
  signInPair?: NonNullable<ConnectorUplinkServerOptions["signInPair"]>["pair"];
  laneLoadAllowsStart?: ReservationPolicy["loadAllowsStart"];
  /** Ends the shutdown drain window; absent uses the real SIDECAR_DRAIN_MS timer. */
  drainTimer?: ShutdownTimer;
}>;

/**
 * The conversations the host's own connector proved for this machine's Muse panes, by terminal. The
 * host reads Herdr itself, which lists none for a Muse.
 */
class HostMuseConversations {
  readonly #known = new Map<string, string>();
  /** Terminals the current connection has named a conversation for. */
  readonly #carried = new Set<string>();

  public newConnection(): void {
    this.#carried.clear();
  }

  public reset(): void {
    this.#known.clear();
    this.#carried.clear();
  }

  /** True when a row of this machine's now reads differently. */
  public heard(event: RawFeedEvent): boolean {
    if (event.event !== "agent.list") return false;
    const muses = new Map(event.agents.filter((agent) => agent.agent === herdrAgentKindFor("muse"))
      .map((agent) => [agent.terminal_id, museSessionStateOf(agent.agent_session)]));
    let changed = false;
    for (const [terminalId, state] of muses) {
      switch (state.kind) {
        case "unproven":
          break;
        case "none":
          this.#carried.delete(terminalId);
          changed = this.#known.delete(terminalId) || changed;
          break;
        case "bound":
          this.#carried.add(terminalId);
          changed ||= this.#known.get(terminalId) !== state.conversation;
          this.#known.set(terminalId, state.conversation);
          break;
      }
    }
    for (const terminalId of this.#carried) {
      if (muses.has(terminalId)) continue;
      this.#carried.delete(terminalId);
      changed = this.#known.delete(terminalId) || changed;
    }
    return changed;
  }

  /** This machine's own list, with each Muse row's conversation; a terminal without a Muse loses it. */
  public apply(event: RawFeedEvent): RawFeedEvent {
    if (event.event !== "agent.list") return event;
    const muses = new Set(event.agents.filter((agent) => agent.agent === herdrAgentKindFor("muse")).map((agent) => agent.terminal_id));
    for (const terminalId of this.#known.keys()) if (!muses.has(terminalId)) this.#known.delete(terminalId);
    const stateFor = (terminalId: string): MuseSessionState => {
      const session = this.#known.get(terminalId);
      return session === undefined ? { kind: "unproven" } : { kind: "bound", conversation: session };
    };
    return { ...event, agents: event.agents.map((agent) => withMuseSession(agent, stateFor)) };
  }
}

/**
 * The sidecar's own node, read straight from its daemon. Each complete list is stamped with Cairn
 * agent IDs from the store the local connector writes, then merged with the roster and the parent
 * assignments, in the connector's order, so a host row carries what the connector's binder would give it (CAI-2194).
 * The store is only read here; the local connector writes its display hints.
 */
export class LocalMetadataFeedSource implements DaemonFeedSource {
  public readonly nodeId: string;
  public readonly heartbeatIntervalMs: number;
  readonly #source: DaemonFeedSource;
  readonly #roster: DispatchRosterReader | undefined;
  readonly #parentLinks: AgentParentLinks | undefined;
  readonly #identities: Readonly<{ cache: AgentIdentityCache; herdrSession: string }> | undefined;
  readonly #sessionStatus: ClaudeSessionStatusReader | undefined;
  readonly #laneTickets: LaneTicketReader | undefined;
  readonly #activeRuns: ActiveRunReader | undefined;
  readonly #paneReaders: PaneReaders | undefined;
  readonly #connectorFeed: DaemonFeedSource | undefined;
  readonly #museRead: boolean;
  readonly #windowsMuse: boolean;
  /** Reads launch processes for the Muse Bypass mark and Gemini model readback. */
  readonly #museProcesses: AgentProcessReader | undefined;
  readonly #muse = new HostMuseConversations();
  readonly #diagnostics: (message: unknown) => void;

  public constructor(options: Readonly<{
    source: DaemonFeedSource;
    rosterPath?: string;
    identities?: Readonly<{ path: string; herdrSession: string }>;
    /** Stamps this machine's Claude agents with their session file's status, as a connector would (CAI-2472). */
    claudeSessionStatus?: ClaudeSessionStatusReader;
    /** This machine's connector state root, whose start store says which ticket each lane launched for. */
    connectorStateRoot?: string;
    /** Stamps this machine's panes with the run-and-notify run they wait on, as a connector would (CAI-6101). */
    activeRuns?: ActiveRunReader;
    /** Stamps the launch and the live permission mode, as a connector would (CAI-6757). */
    paneReaders?: PaneReaders;
    /** The lists this machine's own connector sends the host, which carry its Muse conversations. */
    connectorFeed?: DaemonFeedSource;
    /** True where the connector reads Muse conversations, so a Muse record binds its row. */
    museRead?: boolean;
    platform?: NodeJS.Platform;
    museProcesses?: AgentProcessReader | undefined;
    diagnostics: (message: unknown) => void;
  }>) {
    this.#source = options.source;
    this.#sessionStatus = options.claudeSessionStatus;
    this.#activeRuns = options.activeRuns;
    this.#paneReaders = options.paneReaders;
    this.#connectorFeed = options.connectorFeed;
    this.#museRead = options.museRead === true;
    this.#windowsMuse = options.platform === "win32";
    this.#museProcesses = options.museProcesses;
    this.#laneTickets = options.connectorStateRoot === undefined ? undefined
      : new LaneTicketReader(options.connectorStateRoot, options.source.nodeId);
    this.nodeId = options.source.nodeId;
    if (options.source.heartbeatIntervalMs === undefined) {
      throw new Error("Local metadata feed source requires a heartbeat interval");
    }
    this.heartbeatIntervalMs = options.source.heartbeatIntervalMs;
    this.#diagnostics = options.diagnostics;
    this.#roster = options.rosterPath === undefined
      ? undefined
      : new DispatchRosterReader({
          path: options.rosterPath,
          nodeId: options.source.nodeId,
          onDiagnostic: (message, error) => options.diagnostics(error ?? message),
        });
    // An assignment from set-parent or the picker overrides the roster's launch parent, as on the connector (CAI-6087).
    this.#parentLinks = options.rosterPath === undefined
      ? undefined
      : new AgentParentLinks({
          path: resolveAgentParentLinksPath(options.rosterPath),
          nodeId: options.source.nodeId,
          onDiagnostic: (message) => options.diagnostics(message),
        });
    this.#identities = options.identities === undefined
      ? undefined
      : {
          cache: new AgentIdentityCache(options.identities.path, (message) => options.diagnostics(message)),
          herdrSession: options.identities.herdrSession,
        };
  }

  public subscribe(
    listener: FeedEventListener,
    lifecycle: FeedSourceLifecycle,
  ): FeedUnsubscribe {
    this.#roster?.start();
    this.#muse.reset();
    this.#museProcesses?.resetFeed();
    let unsubscribe: FeedUnsubscribe;
    let unsubscribeConnector: FeedUnsubscribe | undefined;
    try {
      const renewed = () => { this.#muse.newConnection(); };
      unsubscribeConnector = this.#connectorFeed?.subscribe((event) => {
        if (this.#muse.heard(event)) this.#source.refresh?.();
      }, { open: renewed, closed: renewed, inventorySession: renewed, error: () => undefined });
      unsubscribe = this.#source.subscribe((event, position) => {
        listener(stampAgentReadings(this.#muse.apply(event), this.#readings()), position);
      }, {
        ...lifecycle,
        closed: (reason) => {
          this.#muse.reset();
          this.#museProcesses?.resetFeed();
          lifecycle.closed(reason);
        },
      });
    } catch (error: unknown) {
      unsubscribeConnector?.();
      this.#roster?.stop();
      throw error;
    }
    return () => {
      unsubscribe();
      unsubscribeConnector?.();
      this.#roster?.stop();
      this.#laneTickets?.close();
    };
  }

  #readings(): AgentReadings {
    const launchReadback = this.#paneReaders?.launchReadback;
    return {
      // The host runs no start attempts to tell a routed Gemini from an unrouted one.
      unroutedGemini: undefined,
      identities: { apply: (event) => stampGeminiRoute(this.#stamp(event), this.#laneTickets,
        (message, error) => this.#diagnostics(error ?? message)) },
      laneTickets: { apply: (event) => this.#stampTickets(event) },
      paidPanes: this.#paneReaders?.paidPanes,
      dispatchRoster: this.#roster ?? {
        apply: (event) => mergeDispatchRoster(event, new Map(), this.nodeId, (message) => this.#diagnostics(message)),
      },
      parentLinks: this.#parentLinks,
      launchReadback: launchReadback === undefined ? undefined
        : { apply: (event) => launchReadback.apply(event, terminalId => this.#museProcesses?.readingFor(terminalId)) },
      claudeSessionStatus: this.#sessionStatus,
      livePermissionMode: this.#paneReaders?.livePermissionMode,
      // Needs its own refresh timer and republish, so it stays on the connector.
      slashCommands: undefined,
      activeRuns: this.#activeRuns,
    };
  }

  /** Keys go out through the host's connector, but its agents are read here, so this process has to hear of them. */
  public effortKeySent(paneId: string): void {
    this.#paneReaders?.launchReadback.effortKeySent(paneId);
  }

  public modelSwitched(paneId: string, sessionId: string, at: number): void {
    this.#paneReaders?.launchReadback.modelSwitched(paneId, sessionId, at);
  }

  #stampTickets(event: RawFeedEvent): RawFeedEvent {
    const tickets = this.#laneTickets;
    return tickets === undefined ? event
      : stampLaneTickets(event, ids => tickets.read(ids), (message, error) => this.#diagnostics(error ?? message));
  }

  #stamp(event: RawFeedEvent): RawFeedEvent {
    if (this.#identities === undefined) return event;
    const { cache, herdrSession } = this.#identities;
    const store = cache.current();
    const processes = this.#museProcesses;
    // Claude and Codex rows are proved by their sessions.
    if (processes !== undefined && event.event === "agent.list") {
      const agents = event.agents.filter(agent => agent.agent === herdrAgentKindFor("gemini")
        || (this.#museRead && agent.agent === herdrAgentKindFor("muse")));
      processes.observe({ ...event, agents },
        store.kind === "ok" ? { ...store, records: store.records.filter((record) => record.agentKind === "gemini" || record.agentKind === "muse") } : store,
        herdrSession, this.#museRead, () => this.#source.refresh?.());
    }
    return stampFeedEvent(event, store, herdrSession, (terminalId) => processes?.readingFor(terminalId), undefined, undefined,
      this.#museRead, this.#windowsMuse).event;
  }
}

type PaneReaders = ReturnType<typeof createPaneReaders>;

// A machine with no connector section has no connector to restart an agent, so it reads neither.
function localPaneReaders(config: CairnConfig, daemonClient: HerdrDaemonClient, diagnostics: (message: unknown) => void,
  claudeProcesses: ClaudeSessionStatusReader | undefined, platform: NodeJS.Platform, processes: AgentProcessReader | undefined): PaneReaders | undefined {
  const connector = config.connector;
  if (connector === undefined) return undefined;
  const nodeId = config.daemon.nodeId;
  // The message names the pane, which the error alone does not.
  const onDiagnostic = (message: string, error?: unknown): void => {
    diagnostics(message);
    if (error !== undefined) diagnostics(error);
  };
  return createPaneReaders({
    transcript: connector.transcript,
    stateRoot: connector.paths.stateRoot,
    nodeId,
    spawnRoot: connector.paths.spawnRoot,
    agentRoutes: connector.agentRoutes,
    claudeReader: claudePermissionModeReaderFromConfig(connector.transcript, homedir(), onDiagnostic),
    // The host holds no mask of its own: known key shapes are masked.
    openMask: undefined,
    claudeProcesses,
    readMuse: platform === "darwin" || platform === "win32",
    ...(processes === undefined ? {} : { readProcessStartedAt: async (pid: number) => (await processes.readBirth(pid))?.startedAtMs }),
    // A second Codex app server here would be a new PowerShell start, so Codex session files are found by ID.
    codexServer: undefined,
    readProcessInfo: async (paneId) =>
      (await daemonClient.request(nodeId, "pane.process_info", { pane_id: paneId }, "pane_process_info")).process_info,
    onDiagnostic,
  });
}

function localProcessReader(config: CairnConfig, daemonClient: HerdrDaemonClient,
  diagnostics: (message: unknown) => void, platform: NodeJS.Platform): AgentProcessReader | undefined {
  const connector = config.connector;
  if (connector === undefined || (platform !== "darwin" && platform !== "win32" && platform !== "linux")) return undefined;
  const limit = config.input.daemonCallDeadlineMilliseconds;
  return new AgentProcessReader({
    readProcessInfo: async (paneId) => (await daemonClient.request(config.daemon.nodeId, "pane.process_info",
      { pane_id: paneId }, "pane_process_info")).process_info,
    readStartedAtMs: async (pid, bounds) => platform === "win32"
      ? await readWindowsProcessStartedAtMs(pid, Math.min(limit, bounds?.timeoutMs ?? Infinity), bounds?.signal)
      : await readPosixProcessStartedAtMs({
      pid,
      signal: bounds?.signal,
      timeoutMs: Math.min(limit, bounds?.timeoutMs ?? Infinity),
      maxBufferBytes: connector.uplink.processTableMaxBufferBytes,
    }),
    ...(platform === "win32" ? { readWindowsMuseTable: async () => {
      const table = await readWindowsProcessTable(limit, connector.uplink.processTableMaxBufferBytes,
        new AbortController().signal, { museCommandLines: true });
      if (table.kind === "failed") throw new Error(table.detail);
      return table.rows;
    } } : {}),
    onDiagnostic: (message, error) => { diagnostics(message); if (error !== undefined) diagnostics(error); },
  });
}

function createLocalMetadataFeedSource(options: Readonly<{
  config: CairnConfig;
  daemonClient: HerdrDaemonClient;
  /** Present exactly where the host has an uplink for its own connector. */
  connectorFeed: DaemonFeedSource | undefined;
  diagnostics: (message: unknown) => void;
  timer?: HerdrSocketFeedSourceOptions["timer"];
  appliedPaneGeometry?: AppliedPaneGeometry;
  claudeSessionStatus?: ClaudeSessionStatusReader | undefined;
  platform?: NodeJS.Platform;
}>): LocalMetadataFeedSource {
  const platform = options.platform ?? process.platform;
  const daemonSource = new HerdrSocketFeedSource({
    nodeId: options.config.daemon.nodeId,
    stateFeedUrl: options.config.daemon.stateFeedUrl,
    heartbeatIntervalMs: options.config.feed.heartbeatIntervalMilliseconds,
    agentListTimeoutMs:
      options.config.feed.heartbeatSilenceMilliseconds
      - options.config.feed.heartbeatIntervalMilliseconds,
    retryForProcessLifetime: true,
    onDiagnostic: options.diagnostics,
    ...(options.timer === undefined ? {} : { timer: options.timer }),
    ...(options.appliedPaneGeometry === undefined
      ? {}
      : { appliedPaneGeometry: options.appliedPaneGeometry }),
    onConnectionGenerationChange: (generation) => {
      options.daemonClient.setFeedGeneration(generation);
    },
  });
  const sessionStatus = options.claudeSessionStatus === undefined ? {} : { claudeSessionStatus: options.claudeSessionStatus };
  const herdrSession = options.config.daemon.session ?? HERDR_DEFAULT_SESSION_LABEL;
  const processes = localProcessReader(options.config, options.daemonClient, options.diagnostics, platform);
  const readers = localPaneReaders(options.config, options.daemonClient, options.diagnostics, options.claudeSessionStatus, platform, processes);
  const paneReaders = readers === undefined ? {} : { paneReaders: readers };
  const activeRuns = new ActiveRunReader({
    directory: activeRunDirectory(process.env, homedir()),
    session: herdrSession,
    onDiagnostic: (message, error) => options.diagnostics(error ?? message),
  });
  if (options.connectorFeed === undefined) {
    return new LocalMetadataFeedSource({ source: daemonSource, diagnostics: options.diagnostics, ...sessionStatus, ...paneReaders, activeRuns });
  }
  const rosterPath = resolveDispatchRosterPath(options.config.fleet.dispatchRosterPath);
  return new LocalMetadataFeedSource({
    source: daemonSource,
    diagnostics: options.diagnostics,
    ...sessionStatus,
    ...paneReaders,
    activeRuns,
    rosterPath,
    connectorFeed: options.connectorFeed,
    museRead: processes !== undefined && platform !== "linux",
    museProcesses: processes,
    platform,
    ...(options.config.connector === undefined ? {} : { connectorStateRoot: options.config.connector.paths.stateRoot }),
    // The same path and session the local connector's binder reads (connector bin.ts).
    identities: {
      path: resolveAgentIdentitiesPath(rosterPath),
      herdrSession,
    },
  });
}

/**
 * Which nodes stamp Claude agents with their session status. Because the sidecar's node comes from
 * its daemon feed rather than an uplink, it uses this process's own reader instead of its connector's hello.
 */
export function claudeSessionStatusCapability(
  localNodeId: string,
  localReads: boolean,
  uplinkReads: (nodeId: string) => boolean,
): (nodeId: string) => boolean {
  return (nodeId) => nodeId === localNodeId ? localReads : uplinkReads(nodeId);
}

/** The composed sidecar, plus the fleet leg when the config carried one, which task 2.16 routes
 * a browser resize into and the smoke drives directly. */
export type ComposedSidecar = SidecarHandle &
  Readonly<{
    connectorUplink: ConnectorUplinkServer | undefined;
    openAppAgentRelay(): Promise<ReturnType<typeof createAppAgentRelay> | undefined>;
    pendingJoins: PendingJoinSource;
    opened: Promise<void>;
    updateHeld(): boolean;
    readFleetOccupancy(maxLoadAgeMs?: number): FleetOccupancyReport;
    readUsageSnapshot(): UsageSnapshot;
    bulkMoves: BulkMoves | undefined;
    verificationPackets(): Pick<VerificationPacketsStore, "append" | "readForSubject"> | undefined;
    /**
     * Applies the machine registry of `nextConfig`, or of the config this sidecar was composed from
     * when none is given. Only the registry is re-read: every other key still needs a restart.
     */
    reloadFleet(nextConfig?: CairnConfig, expectedDigest?: string): Promise<FleetReloadOutcome>;
    invalidateLaneAdmissionConfig(): void;
  }>;

/**
 * Admission stays shut until the startup reconciliation has committed. Before this gate the uplink
 * listened first and was fail-closed only because an empty registry answers unknown to every secret,
 * so a later change that warm-started the registry from the store would have opened that window with
 * nothing reporting it. Exported because a dial against the composed sidecar cannot tell this gate
 * from that empty registry: only a populated registry behind it can.
 */
class StartupAdmissionGate implements MachineCredentialVerifier {
  private readonly registry: RevocableMachineRegistry;
  private reconciled = false;
  public heldNode: string | undefined;
  private sealed = false;
  private readonly onSeal: () => void;

  public constructor(registry: RevocableMachineRegistry, onSeal: () => void = () => undefined) {
    this.registry = registry;
    this.onSeal = onSeal;
  }

  public openAfterReconciliation(): void {
    this.reconciled = true;
  }

  /**
   * Shut for the rest of this process. Used when a commit could not confirm itself: the document on
   * disk may be more revoked than the registry in memory, and admitting from the weaker of the two
   * is the failure this prevents.
   */
  public sealAfterIndeterminateCommit(): void {
    if (this.sealed) return;
    this.sealed = true;
    this.onSeal();
  }

  public availability(): "available" | "unavailable" {
    return this.sealed || (!this.reconciled && this.heldNode === undefined) ? "unavailable" : "available";
  }

  public resolve(secret: string): MachineAdmission {
    if (this.availability() === "unavailable") {
      return { kind: "unavailable" };
    }
    const admission = this.registry.resolve(secret);
    return this.heldNode === undefined || (admission.kind === "admitted" && admission.nodeId === this.heldNode) ? admission : { kind: "unavailable" };
  }

  public resolveHash(secretHash: string): MachineAdmission {
    return this.availability() === "available" && this.heldNode === undefined ? this.registry.resolveHash(secretHash) : { kind: "unavailable" };
  }
}

class FleetCompositionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "FleetCompositionError";
  }
}

type DirectoryListingCompositionOptions = Readonly<{
  uplink: ConnectorUplinkServer | undefined;
  machineAuthority: MachineAuthorityRegistry;
  callDeadlineMs: number;
}>;

function createDirectoryResolverPort(
  options: DirectoryListingCompositionOptions,
): RemoteDirectoryResolver {
  return createRemoteDirectoryResolver({
    authority: options.machineAuthority,
    capabilitiesFor: (nodeId) => options.uplink?.actionCapabilitiesFor(nodeId) ?? [],
    isConnectedFor: (nodeId) => options.uplink?.hasControlLeg(nodeId) === true,
    callDeadlineMs: options.callDeadlineMs,
  });
}

type TransferCompatibleLeaseEvent = LeaseTransitionEvent | Readonly<{
  kind: "transferred";
  fromKey: Readonly<{ nodeId: string }>;
  toKey: Readonly<{ nodeId: string }>;
}>;

function leaseCapabilityNodeIds(
  event: TransferCompatibleLeaseEvent,
): readonly string[] {
  if (event.kind !== "transferred") {
    return [event.key.nodeId];
  }
  return event.toKey.nodeId === event.fromKey.nodeId
    ? [event.fromKey.nodeId]
    : [event.fromKey.nodeId, event.toKey.nodeId];
}

function republishLeaseCapabilityStatus(
  consumer: FeedConsumer,
  event: TransferCompatibleLeaseEvent,
): void {
  for (const nodeId of leaseCapabilityNodeIds(event)) {
    consumer.republishStatus(nodeId);
  }
}

export function subscribePromptReconnect(
  consumer: FeedConsumer,
  authority: MachineAuthorityRegistry,
  nodeId: string,
  listener: () => void,
): () => void {
  const wakeWhenReady = (changedNodeId: string): void => {
    if (changedNodeId === nodeId && consumer.rosterGenerationFor(nodeId) !== undefined
      && authority.controlReadiness(nodeId).acknowledgedFence !== undefined) listener();
  };
  const stopRoster = consumer.onRosterComplete(wakeWhenReady);
  const stopAcknowledgement = authority.onFenceAcknowledged(wakeWhenReady);
  return () => { stopRoster(); stopAcknowledgement(); };
}

function createDirectoryListingPort(
  options: DirectoryListingCompositionOptions,
): DirectoryListingPort {
  return createRemoteDirectoryListing({
    authority: options.machineAuthority,
    capabilitiesFor: (nodeId) => options.uplink?.actionCapabilitiesFor(nodeId) ?? [],
    isConnectedFor: (nodeId) => options.uplink?.hasControlLeg(nodeId) === true,
    callDeadlineMs: options.callDeadlineMs,
  });
}

/** Host lanes run as the sidecar's own user; a store they can write runs under the lane-gap-accepted ruling. */
function hostProfileSeparation(authoringRoot: string) {
  return async () => await profileStoreSeparation(authoringRoot, process.getuid?.()) === "isolated"
    ? "isolated" as const
    : "accepted-gap" as const;
}

function composeProfile(config: CairnConfig, options: ComposeSidecarOptions, diagnose: (error: unknown) => void) {
  const folder = authoringFolderFor(config);
  const store = folder.kind === "configured"
    ? createAgentProfileStore(folder.path, config.daemon.nodeId, diagnose, options.profileEnvironment)
    : undefined;
  const reader = store ?? (config.corpus.canonicalNodeId === config.daemon.nodeId ? undefined : null);
  return {
    store,
    routes: store === undefined || folder.kind !== "configured" ? undefined
      : new AgentProfileRoutes(config, store, options.profileSeparation ?? hostProfileSeparation(folder.path)),
    readSpawnProfile: createSpawnProfileReader(reader, diagnose),
  };
}

function agentProfileUplinkOptions(
  store: ReturnType<typeof createAgentProfileStore>,
  admissionGate: StartupAdmissionGate,
  machineRegistry: RevocableMachineRegistry,
): Pick<ConnectorUplinkServerOptions, "agentProfile"> {
  if (store === undefined) return {};
  return { agentProfile: {
    reader: store,
    launchAuthorization: store,
    isCurrentCredential: (nodeId, generation) => admissionGate.availability() === "available"
      && machineRegistry.snapshot.admitted.some((member) => member.nodeId === nodeId && member.credentialGeneration === generation),
  } };
}

function signInPairUplinkOptions(
  pair: ComposeSidecarOptions["signInPair"],
  admissionGate: StartupAdmissionGate,
  machineRegistry: RevocableMachineRegistry,
): Pick<ConnectorUplinkServerOptions, "signInPair"> {
  if (pair === undefined || pair[0] === pair[1]) return {};
  return {
    signInPair: {
      pair: [...pair],
      readCommittedRegistry: () => admissionGate.availability() === "available" ? machineRegistry.snapshot : undefined,
    },
  };
}

function unusedSuffixedMachineName(nodeId: string, usedLabels: ReadonlySet<string>): string {
  const base = machineNameSchema.safeParse(nodeId).success ? nodeId : "Machine";
  let index = 2;
  let fallback: string;
  do {
    const suffix = `-${String(index++)}`;
    fallback = base.slice(0, 64 - suffix.length) + suffix;
  } while (usedLabels.has(fallback.toLowerCase()));
  return fallback;
}

function fleetDefaultMachineNames(
  admitted: RevocableMachineRegistry["snapshot"]["admitted"],
  hostNodeId: string,
): ReadonlyMap<string, string> {
  const savedNodeIds = new Set<string>();
  const savedLabels = new Set<string>();
  const names = new Map(admitted.map(({ nodeId, machineName, machineNameIsDefault, operatorMachineName }) => {
    // Older reports can contain a saved CLI name without the default marker.
    const savedName = operatorMachineName || (machineNameIsDefault === true ? undefined : machineName);
    if (savedName !== undefined) {
      savedNodeIds.add(nodeId);
      savedLabels.add(savedName.toLowerCase());
    }
    return [nodeId, savedName ?? machineName ?? nodeId];
  }));
  if (!names.has(hostNodeId)) names.set(hostNodeId, hostNodeId);
  const usedLabels = new Set([...names.keys(), ...names.values()].map(name => name.toLowerCase()));
  // A node ID fallback can also collide with another machine's reported name.
  let changed: boolean;
  do {
    changed = false;
    for (const [label, group] of Map.groupBy(names, ([, name]) => name.toLowerCase())) {
      if (group.length < 2) continue;
      const nodeIdOwner = group.find(([nodeId, name]) => name === nodeId && !savedLabels.has(label))?.[0];
      for (const [nodeId, name] of group) {
        if (savedNodeIds.has(nodeId) || nodeId === nodeIdOwner) continue;
        let fallback = nodeId;
        if (savedLabels.has(fallback.toLowerCase()) || fallback === name) {
          fallback = unusedSuffixedMachineName(nodeId, usedLabels);
          usedLabels.add(fallback.toLowerCase());
        }
        names.set(nodeId, fallback);
        changed = true;
      }
    }
  } while (changed);
  return names;
}

function setupHostAuthenticator(hostNodeId: string, admissionGate: StartupAdmissionGate, machineRegistry: RevocableMachineRegistry) {
  return (secret: string) => {
    const admitted = admissionGate.resolve(secret);
    if (admitted.kind !== "admitted" || admitted.nodeId !== hostNodeId) return undefined;
    return () => admissionGate.availability() === "available" && machineRegistry.snapshot.admitted.some(
      member => member.nodeId === hostNodeId && member.credentialGeneration === admitted.credentialGeneration,
    );
  };
}

function readSavedAttempts(reservations: LaneReservations | undefined, seenAgents: ReturnType<LaneReservations["openSeenAgents"]> | undefined, after: number) {
  if (reservations === undefined) return { kind: "store-unavailable" as const };
  let issue: Error | undefined;
  const page = reservations.readSavedAttempts(after, error => { issue = error; });
  seenAgents?.reportRead(issue);
  return page;
}

function subscribeSeenAgents(consumer: FeedConsumer, seenAgents: ReturnType<LaneReservations["openSeenAgents"]> | undefined): void {
  if (seenAgents === undefined) return;
  consumer.onRosterComplete(nodeId => {
    const listed = consumer.listedAgents(nodeId)?.flatMap(({ message, snapshot }) => {
      const kind = agentKindForSnapshot(snapshot) ?? snapshot.agent?.trim();
      return kind ? [{ terminalId: snapshot.terminal_id, kind, message }] : [];
    });
    seenAgents.observe(nodeId, listed);
  });
  consumer.subscribe(({ nodeId, message }) => {
    if (message.type === "agent.feed.status" && message.status === "feed-unavailable") seenAgents.resetAbsences(nodeId);
  });
}

/**
 * Where the fleet rows come from. `sidecar.fleet.machines` is the registry; a config that carries
 * only the older connector credential is served as a one-row registry so a machine already in the
 * fleet keeps working, and the deprecation line names the key that replaces it. Exported for the
 * reload test, because resolving these rows is the step that reads a file and can fail.
 */
export async function fleetRegistryRows(
  config: CairnConfig,
  onDiagnostic: (message: string) => void,
): Promise<readonly MachineRegistryRow[]> {
  const fleet = config.sidecar.fleet;
  if (fleet !== undefined) {
    return fleet.machines;
  }
  const connector = config.connector;
  if (connector === undefined) {
    return [];
  }
  onDiagnostic(
    "config key connector.uplink.credentialPath is serving as a one-row fleet registry; sidecar.fleet.machines replaces it",
  );
  // The row's node id is the credential file's own, because there is no registry row to name one.
  const credential = await readMachineRegistryCredential(connector.uplink.credentialPath);
  return [{ nodeId: credential.nodeId, credentialPath: connector.uplink.credentialPath }];
}

/** A host without an uplink keeps no asks store, so only its config can name a crew. */
function reportNoDirectedCrews(config: CairnConfig["sidecar"], hosted: boolean, asks: Readonly<{ readDirectedCrews(): string[] }>,
  diagnostics: (message: string) => void): void {
  const crews = hosted ? asks.readDirectedCrews() : config.directorCopyCrews;
  if (!crews?.length) diagnostics("Director copies disabled. No directed crews.");
}

function reportLegacyFleetUplink(
  hasFleetUplink: boolean,
  hasConnectorUplink: boolean,
  diagnostics: (message: unknown) => void,
): void {
  if (hasFleetUplink || !hasConnectorUplink) return;
  diagnostics(
    "config keys connector.uplink.bindHost and connector.uplink.port are serving as the fleet uplink listener; sidecar.fleet.uplink replaces them",
  );
}

// The sidecar reads its own machine from its daemon rather than through an uplink, so it stamps its own agents.
function localClaudeSessionStatusReader(
  config: CairnConfig,
  option: ClaudeSessionStatusReader | "none" | undefined,
  diagnostics: (message: unknown) => void,
): ClaudeSessionStatusReader | undefined {
  if (option === "none") return undefined;
  return option ?? claudeSessionStatusReaderFor({
    claudeHome: resolveClaudeHome(config.connector?.transcript.claudeHome, process.env, homedir()).path,
    platform: process.platform,
    processTableTimeoutMs: config.input.daemonCallDeadlineMilliseconds,
    processTableMaxBufferBytes: config.connector?.uplink.processTableMaxBufferBytes ?? DEFAULT_CONNECTOR_PROCESS_TABLE_MAX_BUFFER_BYTES,
    heartbeatIntervalMs: config.feed.heartbeatIntervalMilliseconds,
    onDiagnostic: diagnostics,
  });
}

export type HarnessStatusComposition = Readonly<{
  /** The machine's harness field, derived from a fresh snapshot; undefined on a plane with no uplink. */
  harnessFor: (nodeId: string) => HarnessStatusField | undefined;
  /** The same field for a reader that is not the page, so the page is still told of the next change. */
  harnessRead: (nodeId: string) => HarnessStatusField | undefined;
  /** How the machine's Cairn compares with the host's, without counting as stated. */
  cairnDriftFor: (nodeId: string) => HarnessStatusField["drift"]["cairn"] | undefined;
  /** Recomputes every field and restates each machine whose field moved since its last status. */
  inputsChanged: () => void;
}>;

/**
 * Drift is derived state. Every machine's harness field is a pure function of one snapshot: the
 * host's control leg, each machine's feed availability as the browser sees it, and every report.
 * Each status reads it whole, and every change to any input recomputes it whole.
 */
export function startPaneStatus(status: PaneOccupancyActionResult["status"]): "live" | "missing" | "unknown" {
  return status === "occupied" ? "live" : status === "empty" ? "missing" : "unknown";
}

export function composeHarnessStatus(options: Readonly<{
  hostNodeId: string;
  uplink: () => Pick<ConnectorUplinkServer, "harnessFor" | "hasControlLeg"> | undefined;
  feed: () => Pick<FeedConsumer, "availability" | "restateStatuses"> | undefined;
  agentConfigHead: () => AgentConfigHead | undefined;
}>): HarnessStatusComposition {
  // What each machine's last status said, so a recompute restates only the machines that moved.
  const stated = new Map<string, HarnessStatusField>();
  const derive = (): ReadonlyMap<string, HarnessStatusField> => {
    const uplink = options.uplink();
    const machines = new Map(Array.from(options.feed()?.availability() ?? [], ([nodeId, available]) =>
      [nodeId, { available, reading: uplink?.harnessFor(nodeId) }] as const));
    return deriveHarnessStatuses({
      hostNodeId: options.hostNodeId,
      hostLegConnected: uplink?.hasControlLeg(options.hostNodeId) === true,
      machines,
      agentConfigHead: options.agentConfigHead(),
      now: Date.now(),
    });
  };
  return {
    harnessFor: (nodeId) => {
      // A plane with no uplink has no connector to report harnesses, so it states nothing about them.
      if (options.uplink() === undefined) return undefined;
      const field = derive().get(nodeId);
      if (field !== undefined) stated.set(nodeId, field);
      return field;
    },
    harnessRead: (nodeId) => options.uplink() === undefined ? undefined : derive().get(nodeId),
    cairnDriftFor: (nodeId) => derive().get(nodeId)?.drift.cairn,
    inputsChanged: () => {
      options.feed()?.restateStatuses(movedMachines(stated, derive()));
    },
  };
}

/** The machines whose stated field differs from the fresh one; a machine no longer on the feed is forgotten. */
function movedMachines(stated: Map<string, HarnessStatusField>, statuses: ReadonlyMap<string, HarnessStatusField>): string[] {
  const moved: string[] = [];
  for (const [nodeId, field] of stated) {
    const next = statuses.get(nodeId);
    if (next === undefined) stated.delete(nodeId);
    else if (!isDeepStrictEqual(field, next)) moved.push(nodeId);
  }
  return moved;
}

const ownerAccessFor = (vault: CredentialVault | undefined) => (vault === undefined ? undefined : (owner: string) => readOwnerAccess(vault, owner));
const readyOwnersFor = (vault: CredentialVault | undefined) => (vault === undefined ? undefined : () => readReadyOwners(vault));
/** One reader, so merge, status, keel and map reads share each key's send slot, cooldown and budget. */
function githubReaderFor(vault: CredentialVault | undefined, diagnostics: (message: unknown) => void): GitHubMergeReader | undefined {
  const access = ownerAccessFor(vault);
  const readyOwners = readyOwnersFor(vault);
  return access === undefined || readyOwners === undefined ? undefined
    : new GitHubMergeReader({ access, readyOwners, diagnostics, refreshIntervalMs: SETTINGS_REFRESH_INTERVAL_SECONDS * 1000 });
}

const mapSourceFor = (github: GitHubMergeReader | undefined) => (github === undefined ? undefined : githubMapSource(github));
// Without an uplink no machine reports a sync, so there is no master to read.
const agentConfigHeadSource = (uplink: unknown, github: GitHubMergeReader | undefined) => (uplink === undefined ? undefined : mapSourceFor(github));

function createGitHubAccessRoutes(config: CairnConfig, vault: CredentialVault | undefined, uplink: ConnectorUplinkServer | undefined,
  admittedGeneration: (nodeId: string) => number | undefined): GitHubAccessRoutes | undefined {
  if (vault === undefined) return undefined;
  const routes = new GitHubAccessRoutes(config.sidecar, vault, fetch,
    configuredPageOrigin(config.sidecar, config.tunnel?.browserHostname));
  uplink?.useGitHubAccess(async (owner, nodeId) => {
    const token = await routes.readToken(owner);
    return token.kind === "missing" && nodeId !== config.daemon.nodeId
      ? { kind: "missing", browserOrigin: configuredPublicBrowserOrigin(config.sidecar.allowedOrigins, config.tunnel?.browserHostname) }
      : token;
  }, admittedGeneration);
  return routes;
}

function createGitHubAppRoutes(config: CairnConfig, stateDirectory: string, diagnostics: (message: string) => void): GitHubAppRoutes | undefined {
  const vault = githubAppsVault(stateDirectory);
  const probe = githubAppsProbeVault(stateDirectory);
  const workflowVault = githubWorkflowAppsVault(stateDirectory);
  const workflowProbe = githubWorkflowAppsProbeVault(stateDirectory);
  if (vault === undefined || probe === undefined || workflowVault === undefined || workflowProbe === undefined) return undefined;
  const stores = { checks: { vault, probe }, "workflow-push": { vault: workflowVault, probe: workflowProbe } };
  return new GitHubAppRoutes(config.sidecar, stores, { diagnostics });
}

function workflowPublicOrigin(sidecar: CairnConfig["sidecar"], publicOrigin: string | undefined): string | undefined {
  return sidecar.access === undefined ? undefined : publicOrigin;
}

export async function composeSidecar(
  config: CairnConfig,
  options: ComposeSidecarOptions = {},
): Promise<ComposedSidecar> {
  // A throw after the fleet-state lock opens returns no handle, so nothing else could release the lock or the lane
  // store. The caller sees the original error; a failed close is only reported (CAI-6354).
  const startup: { close?: () => Promise<void> } = {};
  try { return await composeStartedSidecar(config, options, startup); }
  catch (error) {
    await startup.close?.().catch((closeError: unknown) => {
      try { (options.onDiagnostic ?? console.error)(`could not close the fleet state after a failed start: ${closeError instanceof Error ? closeError.message : String(closeError)}`); }
      catch { /* A failing sink must not replace the original error. */ }
    });
    throw error;
  }
}

// Only a sidecar that holds the run lock removes the old text lock; backup and restore leave it.
async function deleteOldTextLock(path: string | undefined, diagnostics: (message: string) => void): Promise<void> {
  if (path === undefined) return;
  await rm(path, { force: true }).catch((error: unknown) => {
    diagnostics(`could not delete the old lock file ${path}: ${error instanceof Error ? error.message : String(error)}`);
  });
}

function savedStart(store: DurableRevocationStore, statePath: string, diagnostics: (message: string) => void): string | undefined {
  if (store.startId === undefined) {
    const { holderPath } = installLockDiagnosticPaths(resolveFleetStateLockPaths(statePath).runLockPath);
    diagnostics(`This start could not be saved in ${holderPath}; no move can start until ${PRODUCT_NAME} restarts`);
  }
  return store.startId;
}

// A host without an uplink has no lanes, so the board shows nobody's name.
function agentsForBoard(agents: PullRequestAgents, uplink: unknown): PullRequestAgents | undefined {
  return uplink === undefined ? undefined : agents;
}

function resetSample(id: string | undefined, used: number, measured: string | null, refresh: string | null): ResetAccountSample[] {
  return id === undefined || measured === null ? []
    : [{ id, used, measuredAt: Date.parse(measured), refreshAt: refresh === null ? null : Date.parse(refresh) }];
}

function resetSamples(codex: UsageSnapshot["providers"]["codex"], gemini: ReturnType<ReturnType<typeof createGeminiUsage>["cachedResetAccounts"]>) {
  return {
    codex: codex.status === "fresh" ? codex.accounts.flatMap(({ resetAccountId, accountState, weekly }) =>
      accountState === "active" && weekly.status === "available" && !weekly.stale
        ? resetSample(resetAccountId, weekly.percentUsed, weekly.measuredAt, weekly.resetAt) : []) : [],
    gemini: gemini.flatMap(({ resetAccountId, state, limits }) => {
      const weekly = limits?.weekly;
      return (state === "active" || state === "paused") && weekly?.status === "read" && weekly.after === null
        ? resetSample(resetAccountId, weekly.percentUsed, weekly.measuredAt, weekly.resetAt) : [];
    }),
  };
}

function resetUsageSnapshot(snapshot: UsageSnapshot, news: ReturnType<ResetNews["read"]>): UsageSnapshot {
  const codex = snapshot.providers.codex;
  const providers = codex.status === "fresh" ? { ...snapshot.providers, codex: { ...codex, accounts: codex.accounts.map(row => {
      const account = { ...row };
      delete account.resetAccountId;
      return account;
    }) } } : snapshot.providers;
  return { ...snapshot, providers, ...(news === undefined ? {} : { resetNews: news }) };
}

function museResetPresence(uplink: ConnectorUplinkServer | undefined): [string, boolean][] {
  if (uplink === undefined) return [];
  return [...uplink.controlNodeIds()].flatMap(node => {
    const present = uplink.museCatalogPresence(node);
    return present === undefined ? [] : [[node, present]];
  });
}

function geminiResetClock(now: (() => number) | undefined) {
  return now === undefined ? {} : { clock: () => ({ wallMs: Date.now(), monotonicMs: now() }) };
}

function startResetNews(news: ResetNews, schedule: NonNullable<ComposeSidecarOptions["resetNewsIO"]>["schedule"] =
  (run, delay) => setTimeout(() => { void run(); }, delay).unref()) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const poll = async (): Promise<void> => {
    await news.poll();
    if (!closed) timer = schedule(poll, news.nextPollDelay());
  };
  void poll();
  return () => {
    closed = true;
    clearTimeout(timer);
    news.close();
  };
}

export function sessionInputFeed(consumer: FeedConsumer) {
  return {
    locator: { locate: consumer.locateSession.bind(consumer) },
    occurrenceLocator: consumer,
    inputStateFor: consumer.inputStateForSession.bind(consumer),
    inputStateForAgent: consumer.inputStateForAgent.bind(consumer),
    inputUnconfirmedForAgent: consumer.inputUnconfirmedForAgent.bind(consumer),
  };
}

export function wireDeliveryFeed(authority: Pick<MachineAuthorityRegistry, "onDelivery">,
  consumer: Pick<FeedConsumer, "deliveryStarted" | "deliverySettled">): void {
  authority.onDelivery((event) => {
    if (event.kind === "started") consumer.deliveryStarted(event.nodeId, event.paneId, event.requestId);
    else consumer.deliverySettled(event.nodeId, event.paneId, event.requestId);
  });
}

async function composeStartedSidecar(
  config: CairnConfig,
  options: ComposeSidecarOptions,
  startup: { close?: () => Promise<void> },
): Promise<ComposedSidecar> {
  const diagnostics = options.onDiagnostic ?? ((error: unknown): void => {
    console.error(error);
  });
  let hold = options.updateHold;
  const whileHeld = (read: (held: HostUpdateHold) => void | Promise<void>) => hold === undefined ? undefined : read(hold);
  void whileHeld(held => { if ("unreadableReason" in held) diagnostics(held.unreadableReason); });
  const updateHeld = () => hold !== undefined;
  const holdStopping = new AbortController(), deferred: Array<() => void | Promise<void>> = [];
  const afterOpen = (start: () => void | Promise<void>) => updateHeld() ? void deferred.push(start) : start();
  const defer = (start: () => void) => { void afterOpen(start); };
  const startAfterOpen = <Result>(start: () => Result) => {
    let result: Result | undefined;
    defer(() => { result = start(); });
    return () => result;
  };
  // Read off the config rather than by resolving the rows: resolving reads a credential file, and
  // that read belongs inside the reload's protected body, not ahead of it (F4).
  const configuredMachineCount = config.sidecar.fleet?.machines.length ?? 0;
  const sidecarIncarnation = randomUUID();
  const sidecarFleetUplink = config.sidecar.fleet?.uplink;
  const connectorUplink = config.connector?.uplink;
  const configuredUplink = sidecarFleetUplink ?? connectorUplink;
  const hostNodeId = config.daemon.nodeId;
  const loadInterval = connectorUplink?.keepaliveIntervalMilliseconds ?? DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS;
  const loadFreshness = 3 * loadInterval;
  reportLegacyFleetUplink(sidecarFleetUplink !== undefined, connectorUplink !== undefined, diagnostics);
  if (configuredMachineCount > 0 && configuredUplink === undefined) {
    throw new FleetCompositionError(
      `sidecar.fleet.machines names ${configuredMachineCount} machine(s) but config key "sidecar.fleet.uplink" is absent, so there is no uplink for them to dial`,
    );
  }
  // A no-uplink sidecar serves its own daemon only for feed observation.
  const machineRegistry = new RevocableMachineRegistry();
  const admissionGate = new StartupAdmissionGate(machineRegistry, () => { void pendingJoins.seal(); });
  const pendingJoins = new PendingJoinStore(admissionGate, options.joinClock, (message) => diagnostics(message), createJoinAdmitter(config.fleet?.reviewResearchHostNodeId));
  const statePath = resolveFleetStatePath(config.sidecar.fleet?.statePath);
  const injectedStore = options.revocationStore;
  let revocationStore: RevocationStore;
  let closeRevocationStore: () => Promise<void>;
  let leftOverLockPath: string | undefined;
  let startId: string | undefined;
  if (injectedStore === undefined && configuredUplink === undefined) {
    // No fleet uplink means no machine can be admitted here, so there is no revocation to remember.
    // Opening a store anyway would take the shared state lock, and every sidecar composed
    // on this machine would contend for one lock none of them needs.
    revocationStore = new MemoryRevocationStore();
    closeRevocationStore = (): Promise<void> => Promise.resolve();
  } else if (injectedStore === undefined) {
    const durableStore = new DurableRevocationStore({ statePath, command: SERVER_LOCK_COMMAND });
    // The lock before anything else: a second sidecar on this state directory must refuse to start
    // rather than reach the point where two processes replace one document.
    await durableStore.open();
    startId = savedStart(durableStore, statePath, diagnostics);
    revocationStore = durableStore;
    closeRevocationStore = (): Promise<void> => durableStore.close();
    leftOverLockPath = resolveFleetStateLockPaths(statePath).textLockPath;
  } else {
    revocationStore = injectedStore;
    closeRevocationStore = (): Promise<void> => Promise.resolve();
  }
  const telemetryStopping = new AbortController();
  const eventLoopWatcher = new EventLoopWatcher({
    onRecord: (record) => {
      console.error(`cairn-sidecar: ${JSON.stringify(record)}`);
      void emitEventLoopLag(record, telemetryStopping.signal).catch((error: unknown) => {
        if (!telemetryStopping.signal.aborted) diagnostics(error);
      });
    },
    onRecordError: (error) => diagnostics(error),
  });
  eventLoopWatcher.start();
  const stopEventLoopWatcher = (): void => {
    eventLoopWatcher.stop();
    telemetryStopping.abort();
  };
  startup.close = async () => {
    stopEventLoopWatcher();
    await closeRevocationStore();
  };
  await afterOpen(() => deleteOldTextLock(leftOverLockPath, diagnostics));
  // Read before the uplink listens. A document this sidecar cannot read must never become a
  // listening socket, because the reload would then be deciding admission from a revoked set it
  // could not load. The browser is unaffected: only the fleet leg is closed.
  // Held by this sidecar whatever its uplink: with none, every reply names canonical-not-connected.
  const corpusPublication = new CorpusPublicationStore({
    canonicalNodeId: config.corpus.canonicalNodeId,
    onDiagnostic: (message) => diagnostics(message),
  });
  // Read by stores built before the consumer; set once it exists.
  const composedConsumer: { current: FeedConsumer | undefined } = { current: undefined };
  const fleetStateReadable = await revocationStateIsReadable(
    revocationStore,
    statePath,
    diagnostics,
  );
  await whileHeld(async () => {
    const snapshot = fleetStateReadable ? await revocationStore.read() : undefined;
    if (snapshot === undefined) return;
    machineRegistry.applySnapshot({ ...snapshot, admitted: snapshot.admitted.filter(member => member.nodeId === hostNodeId) });
    admissionGate.heldNode = hostNodeId;
  });
  const admittedGeneration = (nodeId: string): number | undefined => {
    // The registry can revoke a credential before its control socket closes.
    if (admissionGate.availability() !== "available") return undefined;
    return machineRegistry.snapshot.admitted.find((member) => member.nodeId === nodeId)?.credentialGeneration;
  };
  const readDisks = () => fleetDisks(new Set([hostNodeId, ...machineRegistry.admittedGenerations().keys()]), nodeId => {
    const generation = admittedGeneration(nodeId);
    return generation === undefined ? undefined : uplink?.machineLoadFor(nodeId, generation);
  }, { limit: config.sidecar.lowDisk ?? DEFAULT_LOW_DISK_LIMIT, ttlMs: loadFreshness, nameFor: nodeId => machineNameFor(nodeId) });
  const providerUsage = new ProviderUsageReadings({
    admittedGeneration,
    sourceFor: (provider) => getProviderUsageSource(config, provider),
  });
  // One reading behind both the refused start and Fleet Health.
  const hasNoAccount = (provider: "claude" | "codex") => providerUsage.hasNoAccount(provider, config.modelRelay?.gatewayNodeId);
  const accountRefusalFor = createGatewayAccountRefusal({ launchRoutesFor: (nodeId) => uplink?.launchRoutesFor(nodeId), hasNoAccount });
  const gatewayPause = new GatewayPause({ paused: () => readGatewayWritesPaused(options.stateEnvironment ?? process.env,
    (error) => diagnostics(new Error("The host record can't be read, so gateway writes are paused", { cause: error }))),
    transitMilliseconds: config.sidecar.uplink.maximumTransitAllowanceMs, unheard: () => uplink?.machinesNotHeard() ?? [] });
  const gatewayStartRefusal = createGatewayStartRefusal({ launchRoutesFor: (nodeId) => uplink?.launchRoutesFor(nodeId),
    moving: () => readGatewaysMovingSync(options.stateEnvironment ?? process.env, (error) => diagnostics(new Error("The host record can't be read", { cause: error }))) });
  const providerAccountsDispatch = createProviderAccountsDispatch({
    pause: gatewayPause,
    relay: config.modelRelay,
    usage: config.sidecar.providerUsage?.codex,
    authority: () => machineAuthority,
    uplink: () => uplink,
    // The Gemini balancer has no usage reading to drop.
    onAccountsAdded: (balancer) => { if (balancer !== "gemini") providerUsage.discard(balancer); },
  });
  const paidKeyRefusalFor = createPaidKeyRefusal({
    launchRoutesFor: (nodeId) => uplink?.launchRoutesFor(nodeId),
    listAccounts: () => providerAccountsDispatch({ balancer: "claude", op: "list" }, () => true),
  });
  const loadAllowsStart: NonNullable<ReservationPolicy["loadAllowsStart"]> = (nodeId) => {
    if (nodeId === hostNodeId) return laneLoadAllowsStart(lastHostLoad, performance.now(), loadFreshness);
    const generation = admittedGeneration(nodeId);
    if (generation === undefined) return undefined;
    return laneLoadAllowsStart(uplink?.machineLoadFor(nodeId, generation), performance.now(), loadFreshness);
  };
  const lanePolicyFor = (candidate: CairnConfig) => laneReservationPolicy(candidate, options.laneLoadAllowsStart, loadAllowsStart, (nodeId) => {
    const generation = admittedGeneration(nodeId);
    if (generation === undefined) return undefined;
    const reading = uplink?.laneCalibrationFor(nodeId, generation);
    return reading?.kind === "current" ? reading.record.maxVerifiedLanes : undefined;
  });
  const cairnStateDirectory = dirname(resolveFleetStatePath(undefined, options.stateEnvironment ?? process.env));
  const githubVault = githubAccessVault(cairnStateDirectory);
  const hostUpdateNotice = new HostUpdateNotice(cairnStateDirectory, (error) => diagnostics(error));
  const github = githubReaderFor(githubVault, diagnostics);
  const machineReports = new MachineReports({
    path: resolveMachineReportsPath(statePath),
    admittedGeneration: (nodeId) => machineRegistry.admittedGenerations().get(nodeId),
    onDiagnostic: (message) => diagnostics(message),
    start: startId,
  });
  /** One check at a time, and none after close. */
  const moveCheck = { last: Promise.resolve(), closed: false };
  const machineUpdates: { current?: MachineUpdates | undefined } = {};
  // The uplink listens before the updates exist, and a hello from that time still settles a run.
  const reportedBuilds = new Map<string, string>();
  const reportedCorpusTools = new Map<string, CorpusToolsReport>();
  const releaseFleetStateLock = closeRevocationStore;
  const { reservations, repositories, repositoryMaps, onStartReply, close: closeFleetState } = composeLaneReservations({
    github, config, statePath, diagnostics, policy: lanePolicyFor(config), afterOpen: defer,
    closeLock: async () => {
      moveCheck.closed = true;
      await machineReports.written();
      await moveCheck.last;
      await releaseFleetStateLock();
    },
    uplinkConfigured: configuredUplink !== undefined, injectedStore, fleetStateReadable,
    inventory: () => composedConsumer.current?.occupancyInventory() ?? [],
  });
  closeRevocationStore = closeFleetState;
  const localAppliedPaneGeometry = configuredUplink === undefined || !fleetStateReadable
    ? undefined
    : new AppliedPaneGeometry({ onDiagnostic: diagnostics });
  const fleetDefaultsSource = config.sidecar.fleetDefaults === undefined
    ? undefined : new FleetDefaultsSource(
        resolveFleetDefaultsSourcePath(config.sidecar.fleetDefaults.path),
        undefined,
        diagnostics,
      );
  const agentConfigPoll: { head?: () => AgentConfigHead | undefined } = {};
  const harnessStatus = composeHarnessStatus({
    agentConfigHead: () => agentConfigPoll.head?.(),
    hostNodeId: config.daemon.nodeId,
    uplink: () => uplink,
    feed: () => composedConsumer.current,
  });
  const updateFor = updateCommands({
    hostNodeId: config.daemon.nodeId,
    build: options.releaseBuild,
    bootstrapUrl: options.bootstrapUrl,
    reportFor: (nodeId) => machineReports.read(nodeId),
    cairnDriftFor: harnessStatus.cairnDriftFor,
    feed: () => composedConsumer.current,
    lastUpdateFailed: (nodeId) => machineUpdates.current?.lastUpdateFailed(nodeId) === true,
  });
  const restateHost = (): void => composedConsumer.current?.restateStatuses([config.daemon.nodeId]);
  const provenBuilds = composeProvenBuilds(options, statePath, restateHost, diagnostics);
  // Built before the uplink so no hello goes unheard; its dispatch reads the authority only once a leg is ready.
  let publishGatewayStatus: Awaited<ReturnType<typeof composeGatewayCleanupStatus>>["onPass"];
  await afterOpen(async () => { publishGatewayStatus = (await composeGatewayCleanupStatus(statePath, config.modelRelay?.gatewayNodeId, sidecarIncarnation, fleetStateReadable, diagnostics)).onPass; });
  const gatewayKeys = composeGatewayKeys({
    pause: gatewayPause,
    onPass: async pass => { await publishGatewayStatus?.(pass); },
    gatewayNodeId: config.modelRelay?.gatewayNodeId,
    balancers: config.modelRelay?.balancers,
    uplinkConfigured: configuredUplink !== undefined,
    fleetStateReadable,
    authority: () => machineAuthority,
    uplink: () => uplink,
    registry: machineRegistry,
    onDiagnostic: (message) => diagnostics(message),
  });
  const caDirectoryPrivate = await secureFleetGatewayCaDirectory(cairnStateDirectory, config.modelRelay?.gatewayNodeId, (message) => diagnostics(message));
  const gatewayRecord = createGatewayRecord(options.stateEnvironment ?? process.env, diagnostics);
  await gatewayRecord.refresh();
  const fleetModelGateway = composeFleetModelGateway({
    cairnState: cairnStateDirectory, localNodeId: config.daemon.nodeId, gatewayNodeId: config.modelRelay?.gatewayNodeId,
    balancers: config.modelRelay?.balancers, caDirectoryPrivate, readRecord: gatewayRecord.current,
    relayHostname: config.tunnel.relayHostname, onDiagnostic: (message) => diagnostics(message),
  });
  let saidMoveRefusal: string | undefined;
  const sayMoveRefusal = (): void => {
    if (moveCheck.closed) return;
    moveCheck.last = moveCheck.last.then(async () => {
      await machineReports.written();
      const refusal = await readMoveRefusal("gateways", statePath, options.stateEnvironment ?? process.env);
      if (refusal !== undefined && refusal !== saidMoveRefusal) diagnostics(`model gateway: no move can start: ${refusal}`);
      saidMoveRefusal = refusal;
    }).catch((error: unknown) => { diagnostics(`model gateway: could not check whether a move can start: ${String(error)}`); });
  };
  // The uplink listens before the router exists, so a lane dial in that window is refused.
  const profile = composeProfile(config, options, diagnostics);
  const { readSpawnProfile } = profile;
  const laneRoute: { serve?: (lane: UplinkLane) => void } = {};
  const roleFaultAlerts: { current?: RoleFaultAlerts | undefined } = {};
  const gatewayRefusalAlerts: { current?: GatewayRefusalAlerts } = {};
  let shuttingDown = false;
  const uplink = configuredUplink === undefined || !fleetStateReadable
    ? undefined
    : await ConnectorUplinkServer.start({
        bindHost: configuredUplink.bindHost,
        port: configuredUplink.port,
        helloTimeoutMs: connectorUplink?.helloTimeoutMilliseconds
          ?? config.sidecar.helloTimeoutMilliseconds,
        keepaliveIntervalMs: connectorUplink?.keepaliveIntervalMilliseconds
          ?? DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS,
        keepaliveTimeoutMs: connectorUplink?.keepaliveTimeoutMilliseconds
          ?? DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_TIMEOUT_MILLISECONDS,
        initialTransitAllowanceMs: config.sidecar.uplink.initialTransitAllowanceMs,
        maximumTransitAllowanceMs: config.sidecar.uplink.maximumTransitAllowanceMs,
        minimumActionBudgetMs: config.sidecar.uplink.minimumActionBudgetMs,
        lateReplyGraceMs: config.sidecar.uplink.lateReplyGraceMs,
        maxPendingActions: config.sidecar.uplink.maxPendingActions,
        maxObservationActions: config.sidecar.uplink.maxObservationActions,
        verifier: admissionGate,
        updateHeld,
        pendingJoins,
        saveMachineName: async (nodeId, generation, name, isDefault) => {
          if (await fleetReloader.setMachineName(nodeId, generation, name, isDefault)) {
            const feed = composedConsumer.current;
            feed?.restateStatuses(feed.availability().keys());
          }
        },
        saveMachineReport: (nodeId, generation, report) => {
          // A refused connector dials again several times a second, so only a change goes to the pages.
          const changed = machineReports.record(nodeId, generation, report);
          const said = () => JSON.stringify([reportedBuilds.get(nodeId), reportedCorpusTools.get(nodeId)]);
          const before = said();
          if (changed && nodeId !== config.daemon.nodeId) composedConsumer.current?.restateStatuses([nodeId]);
          reportedBuilds.set(nodeId, report.build);
          // A refused connector's report names no tools, so the last full hello's stay.
          if (report.corpusTools !== undefined) reportedCorpusTools.set(nodeId, report.corpusTools);
          if (changed || before !== said()) restateHost();
          machineUpdates.current?.reported(nodeId, report.build);
        },
        joinDestination: hostJoinDestination(config),
        hostNumber: options.hostNumber,
        onRoleFault: (nodeId, report) => roleFaultAlerts.current?.take(nodeId, report),
        moveRecord: createMoveRecordRoute(options.stateEnvironment ?? process.env, config.daemon.nodeId),
        moveQuestionPending: (nodeId) => moveQuestionPending(nodeId, options.stateEnvironment ?? process.env),
        movePipe: createMovePipe(options.stateEnvironment ?? process.env, diagnostics),
        incarnation: sidecarIncarnation,
        build: options.releaseBuild,
        localNodeId: config.daemon.nodeId,
        corpusPublication,
        providerUsage,
        fleetDefaultsFor: () => fleetDefaultsSource?.current(),
        onGatewayKeyState: (nodeId, report) => gatewayKeys?.helloReceived(nodeId, report),
        onGatewayKeyReport: (nodeId, report) => gatewayKeys?.reportReceived(nodeId, report),
        onHarnessInputChange: () => harnessStatus.inputsChanged(),
        ...fleetModelGateway,
        gatewaysMoving: () => {
          const move = readRunningMoveSync(options.stateEnvironment ?? process.env, diagnostics);
          return move === "unread" ? "move-unknown" : move?.role === "gateways";
        },
        endedMove: (move) => readEndedMoveSync(move, options.stateEnvironment ?? process.env,
          (error) => diagnostics(error)),
        onCorpusTools: (nodeId, report) => {
          if (isDeepStrictEqual(reportedCorpusTools.get(nodeId), report)) return;
          reportedCorpusTools.set(nodeId, report);
          composedConsumer.current?.restateStatuses([nodeId]);
        },
        onRoleReports: (nodeId, reports) => {
          fleetModelGateway.onRoleReports(nodeId, reports);
          // Recorded first, so that the judging below waits for this report's write too.
          const changed = machineReports.recordRoles(nodeId, reports);
          gatewayRefusalAlerts.current?.hear(nodeId, reports);
          if (changed) sayMoveRefusal();
        },
        canonicalCorpusNodeId: config.corpus.canonicalNodeId,
        reviewDataHostNodeId: config.reviewHistory?.dataHostNodeId,
        ...agentProfileUplinkOptions(profile.store, admissionGate, machineRegistry),
        ...signInPairUplinkOptions(options.signInPair, admissionGate, machineRegistry),
        onLane: (lane) => {
          if (updateHeld() || laneRoute.serve === undefined) {
            lane.socket.close(1013, "sidecar is still starting");
            return;
          }
          laneRoute.serve(lane);
        },
        onFeedGenerationChange: (nodeId) => {
          if (nodeId === config.daemon.nodeId) {
            localAppliedPaneGeometry?.clear();
          }
        },
        onDiagnostic: (message, error) => diagnostics(error ?? message),
      });
  // The fence owns per-machine dispatch authority, so the server that carries the legs holds it.
  // Bind the server dispatcher before composing handlers that can issue a remote mutation.
  const machineAuthority = new MachineAuthorityRegistry({
    updateHeldOn: () => updateHeld() ? hostNodeId : undefined,
    onStartReply,
    sendOnControlLeg: (nodeId, frame) => uplink?.sendOnControlLeg(nodeId, frame) ?? false,
    managedStartRefusal: (nodeId, start) =>
      managedStartRefusal(nodeId, reservations?.bulkMoves, uplink?.sourceHoldFor(nodeId), start),
    onDiagnostic: (message, error) => diagnostics(error ?? message),
  });
  const removeGatewayKeyReadiness = startAfterOpen(() => watchGatewayKeyReadiness(machineAuthority, gatewayKeys));
  if (uplink !== undefined) {
    uplink.useAuthority(machineAuthority);
    machineAuthority.bindDispatcher(
      uplink.actionDispatcher as unknown as AuthorityDispatcherPort,
    );
  }
  const paneSources = options.paneSources ?? uplink ?? new UnavailablePaneSourceProvider();
  const daemonClient = options.daemonClient ?? new HerdrDaemonClient({
    nodeId: config.daemon.nodeId,
    stateFeedUrl: config.daemon.stateFeedUrl,
    callDeadlineMs: config.input.daemonCallDeadlineMilliseconds,
    maxReplyFrameBytes: config.input.maxReplyFrameBytes,
  });
  const localSessionStatus = localClaudeSessionStatusReader(config, options.localClaudeSessionStatus, diagnostics);
  const source = createLocalMetadataFeedSource({
    config,
    daemonClient,
    connectorFeed: uplink?.feedSourceFor(config.daemon.nodeId),
    diagnostics,
    claudeSessionStatus: localSessionStatus,
    ...(options.feedTimer === undefined ? {} : { timer: options.feedTimer }),
    ...(localAppliedPaneGeometry === undefined ? {} : { appliedPaneGeometry: localAppliedPaneGeometry }),
  });
  const answerPort = composedAnswerPort({
    config,
    uplink,
    machineAuthority,
    timer: options.fenceReadinessTimer,
    clock: options.fenceReadinessClock,
  });
  const inputScreen = composedAnswerPort({ config, uplink, machineAuthority, callDeadlineMs: config.input.daemonCallDeadlineMilliseconds });
  const questionIdentityTracker = new QuestionIdentityTracker();
  // The epoch is stamped into every questionId on the wire, so it is minted once for the process
  // here and nowhere else: a later rotation would refuse every answer already in flight.
  questionIdentityTracker.beginSession();
  const { launchGeneration, launchRecords, launchTarget, reconcileRegistryLaunches } =
    composeLaunchRecords(reservations, hostNodeId, machineRegistry, admittedGeneration);
  const machineNameFor = (nodeId: string): string | undefined => {
    const { admitted } = machineRegistry.snapshot;
    const member = admitted.find(row => row.nodeId === nodeId);
    const name = fleetDefaultMachineNames(admitted, hostNodeId).get(nodeId);
    return name !== nodeId || name === member?.machineName || name === member?.operatorMachineName ? name : undefined;
  };
  const turnCheckpoint = new TurnCheckpointStore({
    path: `${statePath}.turn-completions.sqlite`,
    onDiagnostic: (message, error) => diagnostics(error === undefined ? message : `${message}: ${error instanceof Error ? error.message : "store error"}`),
  });
  void whileHeld(() => { turnCheckpoint.load(); });
  const sessionTickets = new SessionTicketStore({
    path: `${statePath}.session-tickets.sqlite`,
    onDiagnostic: (message, error) => diagnostics(`${message}: ${error instanceof Error ? error.message : "store error"}`),
  });
  const starts = composeReadinessStarts(statePath, sessionTickets, reservations, diagnostics, updateHeld() ? defer : undefined);
  const readinessOpenPulls = new ReadinessOpenPullsStore({
    path: `${statePath}.readiness.sqlite`,
    onDiagnostic: (message, error) => diagnostics(`${message}: ${error instanceof Error ? error.message : "store error"}`),
  });
  const liftedStops = new LiftedStopStore(`${statePath}.lifted-stops.sqlite`, Date.now, { onDiagnostic: diagnostics });
  const asksPath = `${statePath}.operator-asks`;
  let readSwitchDatabase: ReturnType<typeof operatorAskDisposition>["openDatabase"] = () => undefined;
  const successors = harnessSuccessors(() => readSwitchDatabase(), diagnostics);
  let readDesignatedDirector: () => DirectorDesignation | null = () => {
    const designation = configuredUplink === undefined ? null : readStoredDirectorDesignation(asksPath, diagnostics);
    readDesignatedDirector = () => designation;
    return designation;
  };
  const senderIdentity = new SenderIdentityStore({
    path: `${statePath}.sender-identity.sqlite`,
    successors,
    readDesignatedDirector: () => readDesignatedDirector(),
    onDiagnostic: (message, error) => diagnostics(error === undefined ? message : `${message}: ${error instanceof Error ? error.message : "store error"}`),
  });
  const sentImages = composedSentImages(statePath, senderIdentity, configuredUplink !== undefined, diagnostics);
  const terminalRecord = new TerminalRecord({ path: `${statePath}.terminals.sqlite`, diagnostics });
  const terminals: { current?: TerminalProtection } = {};
  let loggedDirectorReadFailure = false;
  let loggedParentRoleReadFailure = false;
  const readParentRoles = (): ReadonlyMap<string, AgentRole> => {
    const roles = new Map<string, AgentRole>();
    try {
      const director = readDesignatedDirector();
      if (director !== null) roles.set(fleetParentRefKey(fleetParentRefFromWire(director.ref)), "director");
      loggedDirectorReadFailure = false;
    } catch (error: unknown) {
      if (!loggedDirectorReadFailure) {
        loggedDirectorReadFailure = true;
        const detail = error instanceof Error ? error.message : "store error";
        diagnostics(`Director designation failed to load for parents: ${detail}`);
      }
    }
    try {
      const entries = senderIdentity.listRoles().map(({ ref, role }) =>
        [fleetParentRefKey(fleetParentRefFromWire(ref)), role] as const);
      for (const [key, role] of entries) roles.set(key, role);
      loggedParentRoleReadFailure = false;
    } catch (error: unknown) {
      if (!loggedParentRoleReadFailure) {
        loggedParentRoleReadFailure = true;
        const detail = error instanceof Error ? error.message : "store error";
        diagnostics(`Sender identity store failed to read parent roles: ${detail}`);
      }
    }
    return roles;
  };
  const { corpusApprovalEpochFor, localApproval } = composedCorpusApproval(config, hostNodeId, sidecarIncarnation,
    uplink, options.stateEnvironment ?? process.env, diagnostics);
  const consumer = new FeedConsumer([source, ...(options.feedSources ?? [])], {
    successor: successors.successor,
    roleForRef: (ref) => {
      try {
        return senderIdentity.roleForRef(ref);
      } catch {
        return readParentRoles().get(fleetParentRefKey(fleetParentRefFromWire(ref)));
      }
    },
    heartbeatSilenceMs: config.feed.heartbeatSilenceMilliseconds,
    machineNameFor,
    osFor: (nodeId: string) => machineReports.read(nodeId)?.os,
    launchRecords,
    ...(updateHeld() ? {} : { turnCheckpoint }),
    actionCapabilitiesFor: (nodeId: string) => uplink?.actionCapabilitiesFor(nodeId) ?? [],
    corpusApprovalEpochFor,
    launchModelsFor: (nodeId: string) => uplink?.launchModelsFor(nodeId),
    geminiRouteModelsFor: (nodeId: string) => uplink?.geminiRouteModelsFor(nodeId),
    codexModelEffortsFor: (nodeId: string) => uplink?.codexModelEffortsFor(nodeId),
    promptAttachmentsFor: (nodeId: string) => uplink?.promptAttachmentsFor(nodeId) === true,
    guardedStopFor: (nodeId: string) => uplink?.guardedStopFor(nodeId) === true,
    museSwitchFor: (nodeId: string) => uplink?.museSwitchFor(nodeId) === true,
    clearLineFor: (nodeId: string) => uplink?.clearLineFor(nodeId) === true,
    sessionCommandsFor: (nodeId) => uplink?.sessionCommandsFor(nodeId) === true,
    readsClaudeSessionStatusFor: claudeSessionStatusCapability(
      config.daemon.nodeId,
      localSessionStatus !== undefined,
      (nodeId) => uplink?.readsClaudeSessionStatusFor(nodeId) === true,
    ),
    bypassFor: (nodeId: string) => uplink?.bypassFor(nodeId),
    agentCliPresenceFor: (nodeId: string) => uplink?.agentCliPresenceFor(nodeId),
    launchRoutesFor: (nodeId: string) => uplink?.launchRoutesFor(nodeId),
    launchEnvironmentFor: (nodeId: string) => uplink?.launchEnvironmentFor(nodeId),
    corpusHelperFor: (nodeId: string) => uplink?.corpusHelperFor(nodeId),
    outageDeadlineMs: uplink?.feedOutageDeadlineMs,
    canonicalCorpusNodeId: config.corpus.canonicalNodeId,
    corpusHostFor: (nodeId, browserDisplay) => uplink?.corpusHostFor(nodeId, browserDisplay),
    fleetSettingsFor: (nodeId: string) => uplink?.fleetSettingsFor(nodeId),
    harnessFor: harnessStatus.harnessFor,
    harnessReadFor: harnessStatus.harnessRead,
    updateFor,
    // A hello that named no commit is kept as a placeholder word, which is not a build to show.
    buildFor: nodeId => [reportedBuilds.get(nodeId)].find(build => /^[a-f0-9]{40}$/u.test(build ?? "")),
    corpusToolsFor: nodeId => reportedCorpusTools.get(nodeId),
    updateBlockedFor: nodeId => machineUpdates.current?.updateBlocked(nodeId),
    hostUpdateFor: (nodeId) => {
      const proof = nodeId === config.daemon.nodeId ? provenBuilds?.newest() : undefined;
      return proof && hostUpdate(proof, { hostNodeId: config.daemon.nodeId, build: options.releaseBuild }, machineRegistry.admittedGenerations().keys(), (member) => machineReports.read(member), (member) => machineNameFor(member) ?? member);
    },
    slashCommandsFor: (nodeId: string) => uplink?.slashCommandsFor(nodeId),
    onAvailabilityChange: (nodeId) => {
      if (updateHeld()) return;
      harnessStatus.inputsChanged();
      void terminals.current?.reconcile(nodeId);
    },
    fleetDefaultsSourceFor: (nodeId: string) => nodeId === config.daemon.nodeId ? fleetDefaultsSource?.status() : undefined,
    isKnownStartupScreen,
    onDiagnostic: diagnostics,
    question: {
      observer: questionIdentityTracker,
      reader: answerPort,
      paneReadLines: config.question.paneReadLines,
    },
  });
  const seenAgents = reservations?.openSeenAgents(diagnostics, options.seenAgentsClock);
  uplink?.useFeedConsumer(consumer);
  wireDeliveryFeed(machineAuthority, consumer);
  composedConsumer.current = consumer;
  void afterOpen(() => {
    if (updateHeld()) consumer.useTurnCheckpoint(turnCheckpoint);
    subscribeSeenAgents(consumer, seenAgents);
    consumer.useLaneReservations(reservations);
    fleetDefaultsSource?.start(() => consumer.republishStatus(config.daemon.nodeId));
    hostUpdateNotice.start();
  });
  // Every fleet machine reaches the consumer through the reloader, at composition exactly as on a
  // later SIGHUP, so the duplicate-id check and the ordered apply phase have one home each.
  // Which machines THIS process registered a feed source for. The store now remembers admissions
  // across a restart, so the startup reconciliation can compute the removal of a machine that was
  // never live here; tearing down feed state it never built is what the consumer refuses (F5).
  const locallyRegisteredMachines = new Set<string>();
  const retries: { current?: ApiErrorRetries } = {};
  const removedBeforeRetries = new Set<string>();
  const startupAsks: { current?: StartupAsks | undefined } = {};
  let agentRests: ReturnType<typeof startAgentRests> | undefined;
  const fleetReloadEffects: FleetReloadEffects = {
    reconcileLaunches: reconcileRegistryLaunches,
    removeMachine: (nodeId) => {
      startupAsks.current?.removeMachine(nodeId);
      if (retries.current === undefined) removedBeforeRetries.add(nodeId);
      else retries.current.removeMachine(nodeId);
      if (!locallyRegisteredMachines.delete(nodeId)) {
        // Revoked before this process registered it: only its saved turn state is left to delete. The local
        // daemon's feed is never registered here and keeps its turns.
        if (nodeId !== config.daemon.nodeId) consumer.forgetTurns(nodeId);
        return;
      }
      consumer.removeMachine(nodeId);
    },
    closeRevokedLegs: (admittedGenerations) => {
      uplink?.closeRevokedLegs(admittedGenerations);
      gatewayKeys?.registryChanged();
      machineReports.keepAdmitted();
      // Also at start, whose reload drops the machines removed while this host was stopped.
      sayMoveRefusal();
      machineUpdates.current?.keepAdmitted();
      roleFaultAlerts.current?.keepAdmitted();
      gatewayRefusalAlerts.current?.keepAdmitted();
      consumer.restateStatuses(consumer.availability().keys());
    },
    addMachine: (nodeId) => {
      if (uplink === undefined) {
        throw new FleetCompositionError(`machine ${nodeId} has no uplink to be admitted on`);
      }
      if (nodeId === config.daemon.nodeId) {
        // The local connector is admitted for its pane bytes, and this identity is already on the
        // roster through the daemon feed above; a second source would be a duplicate node id.
        // Left out of the registered set, so its removal also leaves that daemon feed alone.
        return;
      }
      // Attributed by the credential's node id, never by this sidecar's own daemon identity.
      consumer.addMachine(uplink.feedSourceFor(nodeId));
      locallyRegisteredMachines.add(nodeId);
    },
  };
  const fleetReloader = new MachineRegistryReloader({
    allowManagementRoles: options.allowManagementRoles ?? false,
    registry: machineRegistry,
    store: revocationStore,
    effects: fleetReloadEffects,
    readCredential: readMachineRegistryCredential,
    onDiagnostic: (message, error) => diagnostics(error ?? message),
    onPublished: () => pendingJoins.reconcile(),
    nameWritesAvailable: () => admissionGate.availability() === "available",
    onIndeterminateCommit: () => {
      // The document may already be the new one, so the registry still live here could admit a
      // secret the file has revoked. Stop admitting rather than serve the weaker of the two.
      admissionGate.sealAfterIndeterminateCommit();
      invalidateLaneAdmissionConfig();
      diagnostics(
        `the fleet revocation state at ${statePath} could not be confirmed after being written, so this sidecar admits no further connector; the browser keeps being served. Recovery: restart the sidecar, which reads the document back and reconciles from it.`,
      );
    },
  });
  const registerAdmittedMachines = (): readonly string[] => {
    const failures: string[] = [];
    for (const nodeId of machineRegistry.admittedGenerations().keys()) {
      if (locallyRegisteredMachines.has(nodeId)) {
        continue;
      }
      try {
        fleetReloadEffects.addMachine(nodeId);
      } catch (error: unknown) {
        failures.push(
          `machine ${nodeId} could not be registered after the startup reconciliation: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return failures;
  };
  let laneConfigEpoch = 0;
  let inboxFleetMachines = config.sidecar.fleet?.machines;
  let laneAutoClose: LaneAutoClose | undefined = undefined;
  let explicitLaneMode = config.sidecar.fleet?.laneCapacityMode !== undefined;
  const invalidateLaneAdmissionConfig = (): void => {
    laneConfigEpoch += 1;
    reservations?.invalidatePolicy();
  };
  uplink?.useSelfRevokeHandler(createSelfRevokeHandler({ environment: process.env, registry: machineRegistry,
    reloader: fleetReloader, rows: (next) => fleetRegistryRows(next, diagnostics),
    seal: () => { admissionGate.sealAfterIndeterminateCommit(); invalidateLaneAdmissionConfig(); }, diagnostic: diagnostics,
  }));
  // `reloadFrom`, so resolving the rows is part of the serialized reload: a legacy credential file
  // that has gone missing since startup is a refused reload rather than a rejection (F4).
  const reloadFleet = async (nextConfig?: CairnConfig, expectedDigest?: string): Promise<FleetReloadOutcome> => {
    let epoch: number;
    const candidatePolicy = nextConfig === undefined ? undefined : lanePolicyFor(nextConfig);
    diagnostics(`${new Date().toISOString()} fleet registry reload started`);
    const outcome = await fleetReloader.reloadFrom(async () => {
      epoch = laneConfigEpoch;
      if (expectedDigest !== undefined) {
        try { await verifyReloadConfigDigest(process.env, expectedDigest); }
        catch (error) {
          if (error instanceof ExactReloadConfigError) invalidateLaneAdmissionConfig();
          throw error;
        }
      }
      if (candidatePolicy !== undefined) {
        try {
          if (reservations === undefined || resolveFleetStatePath(nextConfig?.sidecar.fleet?.statePath) !== statePath) {
            throw new Error("Lane admission requires the current fleet state path and lock");
          }
        } catch (error) { invalidateLaneAdmissionConfig(); throw error; }
      }
      return await fleetRegistryRows(nextConfig ?? config, diagnostics);
    }, (result) => {
      if (result.kind === "refused" && (result.cause === "unavailable" || result.cause === "indeterminate")) {
        invalidateLaneAdmissionConfig();
      }
    }, () => {
      if (nextConfig === undefined || epoch !== laneConfigEpoch) return;
      inboxFleetMachines = nextConfig.sidecar.fleet?.machines;
      const hasMode = nextConfig.sidecar.fleet?.laneCapacityMode !== undefined;
      if (candidatePolicy === undefined || (explicitLaneMode && !hasMode)) reservations?.invalidatePolicy();
      else reservations?.updatePolicy(candidatePolicy);
      explicitLaneMode ||= hasMode;
    });
    diagnostics(`${new Date().toISOString()} fleet registry reload ${outcome.kind}`);
    return outcome;
  };
  if (fleetStateReadable) await afterOpen(async () => {
    // This reload IS the startup reconciliation: every secret the document still calls admitted but
    // the configured rows no longer name is moved to the revoked set by the commit, so a machine
    // removed while the sidecar was stopped is revoked before its first dial can be answered.
    const initialLoad = await reloadFleet().catch((error: unknown) => ({ kind: "refused" as const, reason: String(error) }));
    if (initialLoad.kind === "refused") {
      // Loud at startup, unlike a later reload: there is no previous registry to keep, so a sidecar
      // that came up anyway would serve an empty fleet and look healthy doing it.
      await uplink?.close();
      fleetDefaultsSource?.close();
      hostUpdateNotice.close();
      consumer.close();
      turnCheckpoint.close();
      starts.close();
      readinessOpenPulls.close();
      liftedStops.close();
      sessionTickets.close();
      terminalRecord.close();
      throw new FleetCompositionError(`the fleet registry could not be loaded: ${initialLoad.reason}`);
    }
    // The store remembers admissions across a restart, so a machine carried unchanged or rotated
    // while this sidecar was stopped arrives already admitted and never appears in a reload's added
    // set. Registering by what is admitted, minus what this process already built, covers both.
    for (const failure of registerAdmittedMachines()) {
      diagnostics(failure);
    }
    // A delete that failed before a restart is not remembered, so saved turns for any machine outside the fleet are deleted now.
    consumer.forgetTurnsExcept(new Set([config.daemon.nodeId, source.nodeId, ...(options.feedSources ?? []).map(feed => feed.nodeId),
      ...machineRegistry.admittedGenerations().keys()]));
    if (!updateHeld()) admissionGate.openAfterReconciliation();
  });
  const leases = new LeaseRegistry({
    ttlMs: config.lease.ttlMilliseconds,
    onListenerError: diagnostics,
  });
  // Track the outgoing holder before lease listeners wake writers under the new lease.
  const removeAuthorityLeaseSubscription = machineAuthority.observeLeases(leases);
  const removeAuthorityCapabilitySubscription = leases.onLeaseEvent((event) =>
    republishLeaseCapabilityStatus(consumer, event));
  const answerHandler = new QuestionAnswerHandler({
    reader: consumer,
    leases,
    // Answer daemon calls share the kill timeout until answer-specific config exists.
    port: observeQuestionAnswers(answerPort, (...args) => retries.current?.onAnswer(...args)),
    identityTracker: questionIdentityTracker,
    readLines: config.question.paneReadLines,
    confirmationTimeoutMs: config.input.deliveryTimeoutMilliseconds,
    confirmationPollIntervalMs: config.input.pollIntervalMilliseconds,
    clock: options.fenceReadinessClock,
    timer: options.fenceReadinessTimer,
  });
  const removeDaemonAvailabilitySubscription = consumer.subscribe((message) => {
    if (
      message.nodeId === config.daemon.nodeId
      && message.message.type === "agent.feed.status"
      && message.message.status === "feed-unavailable"
    ) {
      daemonClient.setFeedGeneration(undefined);
    }
  });
  const resolvePromptSender = (message: SessionPromptMessage, context: RouterHandlerContext): PromptSender | undefined =>
    senderIdentity.resolvePromptSender({
      isOperator: isLiveOperator(context),
      ...(context.laneNodeId === undefined ? {} : { laneNodeId: context.laneNodeId }),
      ...(message.senderRef === undefined ? {} : { senderRef: message.senderRef }),
      targetNodeId: message.nodeId,
      targetSessionId: message.sessionId,
      ...(message.occurrenceId === undefined ? {} : { targetOccurrenceId: message.occurrenceId }),
    }, consumer.getRoster());
  const inputHandler = new SessionInputHandler({
    ...sessionInputFeed(consumer),
    questionNeedsOpen: (nodeId, sessionId, agentId) => consumer.questionNeedsOpen(nodeId, sessionId, agentId),
    onFollowUpWritten: (nodeId, occurrenceId, startedAfterWrite) => laneAutoClose?.inputWritten(nodeId, occurrenceId, startedAfterWrite),
    promptSender: senderIdentity,
    sentImages,
    leases,
    isConnectedFor: (nodeId) => uplink?.hasControlLeg(nodeId) === true,
    isReadyForPrompt: (nodeId) => consumer.rosterGenerationFor(nodeId) !== undefined
      && machineAuthority.controlReadiness(nodeId).acknowledgedFence !== undefined,
    onReconnect: (nodeId, listener) => subscribePromptReconnect(consumer, machineAuthority, nodeId, listener),
    port: hearingEffortKeys(config.daemon.nodeId, source, composedInputPort({
      config,
      uplink,
      machineAuthority,
      onWrite: (write, keys, at) => retries.current?.onWrite(write, keys, at),
    })),
    observer: composedInputObserver({
      config,
      daemonClient,
      uplink,
      machineAuthority,
    }),
    readScreen: (nodeId, paneId) => inputScreen.readPane(nodeId, paneId, config.question.paneReadLines),
    occupiedLineReason,
    deliveryTimeoutMs: config.input.deliveryTimeoutMilliseconds,
    pollIntervalMs: config.input.pollIntervalMilliseconds,
    observationLines: config.input.observationLines,
    activity: feedSessionActivity(consumer),
  });
  const pinnedSizes = new PinnedSizes({
    path: `${statePath}.pinned-sizes.sqlite`, afterOpen: defer,
    authority: machineAuthority,
    callDeadlineMs: config.input.deliveryTimeoutMilliseconds,
    onDiagnostic: (message) => diagnostics(message),
    // Columns are known only from this record, for the host's own panes.
    onSent: (nodeId, paneId, outcome) => {
      if (nodeId === config.daemon.nodeId) void localAppliedPaneGeometry?.track(paneId, PINNED_PANE_SIZE, outcome);
    },
  });
  consumer.setPaneSizes((nodeId, row) => pinnedSizes.rowState(nodeId, row));
  pinnedSizes.onPaneReleased((nodeId, paneId) => paneSizing.sizeChanged(nodeId, paneId));
  pinnedSizes.onStateChange((nodeId, cairnAgentId, paneId) => consumer.restatePaneSize(nodeId, cairnAgentId, paneId));
  const paneSizing = composedPaneSizing({
    pinned: pinnedSizes, afterOpen: defer,
    machineAuthority,
    leases,
    consumer,
    uplink,
    callDeadlineMs: config.input.deliveryTimeoutMilliseconds,
    onDiagnostic: (message) => diagnostics(message),
    onResizeStarted: async (request, outcome) => {
      if (
        localAppliedPaneGeometry === undefined
        || request.nodeId !== config.daemon.nodeId
      ) {
        return;
      }
      await localAppliedPaneGeometry.track(
        request.paneId,
        { columns: request.geometry.width, rows: request.geometry.height },
        outcome,
      );
    },
  });
  const forgetHandler = new AgentForgetHandler({
    reservations,
    onDiagnostic: diagnostics,
    authority: machineAuthority,
    feed: consumer,
    capabilitiesFor: (nodeId) => uplink?.actionCapabilitiesFor(nodeId),
    isConnectedFor: (nodeId) => uplink?.hasControlLeg(nodeId) ?? false,
    callDeadlineMs: config.kill.daemonCallTimeoutMilliseconds,
    timer: options.fenceReadinessTimer,
    clock: options.fenceReadinessClock,
  });
  const parentHandler = new AgentParentHandler({ authority: machineAuthority, feed: consumer, leases,
    successor: successors.successor,
    roster: () => parentCandidates(consumer, readParentRoles),
    capabilitiesFor: (nodeId) => uplink?.actionCapabilitiesFor(nodeId), isConnectedFor: (nodeId) => uplink?.hasControlLeg(nodeId) ?? false,
    callDeadlineMs: config.input.deliveryTimeoutMilliseconds, feedDueMs: config.kill.deadlineMilliseconds,
    timer: options.fenceReadinessTimer, clock: options.fenceReadinessClock });
  const ticketHandler = new AgentTicketHandler({ authority: machineAuthority, feed: consumer,
    capabilitiesFor: (nodeId) => uplink?.actionCapabilitiesFor(nodeId), isConnectedFor: (nodeId) => uplink?.hasControlLeg(nodeId) ?? false,
    callDeadlineMs: config.input.deliveryTimeoutMilliseconds, timer: options.fenceReadinessTimer, clock: options.fenceReadinessClock,
    onConfirmed: (agent, ticket) => { sessionTickets.confirmed(agent, ticket, Date.now()); },
    onUnconfirmed: (agent) => { sessionTickets.unconfirmed(agent); } });
  const renameHandler = new AgentRenameHandler({
    authority: machineAuthority,
    feed: consumer,
    leases,
    capabilitiesFor: (nodeId) => uplink?.actionCapabilitiesFor(nodeId),
    isConnectedFor: (nodeId) => uplink?.hasControlLeg(nodeId) ?? false,
    callDeadlineMs: config.input.deliveryTimeoutMilliseconds,
    feedDueMs: config.kill.deadlineMilliseconds,
    timer: options.fenceReadinessTimer,
    clock: options.fenceReadinessClock,
  });
  const bulkMoves = BulkMoves.forFleet(reservations?.bulkMoves, machineAuthority,
    (nodeId) => uplink?.sourceHoldFor(nodeId), config.spawn.daemonCallTimeoutMilliseconds);
  const restartPort = new RemoteRestartPort({
    authority: machineAuthority,
    capabilitiesFor: (nodeId) => uplink?.actionCapabilitiesFor(nodeId),
    callDeadlineMs: config.input.deliveryTimeoutMilliseconds,
    startDeadlineMs: config.spawn.startTimeoutMilliseconds,
    timer: options.fenceReadinessTimer,
    clock: options.fenceReadinessClock,
  });
  const readPaidModel = restartPort.readPaidModel.bind(restartPort);
  const restartHandler = new AgentRestartHandler({
    onDiagnostic: diagnostics,
    ...bulkMoves?.restartAdmission({ deadlineMs: config.input.deliveryTimeoutMilliseconds,
      timer: options.fenceReadinessTimer, clock: options.fenceReadinessClock }),
    feed: consumer,
    leases,
    port: restartPort,
    switchPort: restartPort,
    expectedRouteFor: (nodeId) => uplink?.launchRoutesFor(nodeId)?.claude?.route === "configured"
      ? uplink.managedRoutesFor(nodeId)?.claude : undefined,
    isConnectedFor: (nodeId) => uplink?.hasControlLeg(nodeId) ?? false,
    resumeFor: (nodeId) => uplink?.resumeFor(nodeId) === true,
    museSwitchFor: (nodeId) => uplink?.museSwitchFor(nodeId) === true,
    bypassFor: (nodeId) => uplink?.bypassFor(nodeId),
    accountRefusalFor,
    gatewayStartRefusal,
    paidKeyRefusalFor: async (nodeId, name) => (await paidKeyRefusalFor(nodeId, name))?.message,
    storedRoleFor: storedRoleLookup(senderIdentity, diagnostics),
    ...composeRestartLaunches(reservations, launchTarget, launchRecords),
    wrapUpWaitMs: RESTART_WRAP_UP_WAIT_MS,
    inAgentOrder: (nodeId, sessionId, occurrenceId, operation) =>
      inputHandler.runInAgentOrder(nodeId, sessionId, occurrenceId, operation),
  });
  const corpusHandlers = composedCorpusHandlers({
    config,
    corpusApprovalEpochFor,
    localApproval,
    diagnostics,
    uplink,
    machineAuthority,
    timer: options.fenceReadinessTimer,
    clock: options.fenceReadinessClock,
  });
  const crewNotice = (subject: CrewNoticeSubject) => crewNoticeTargets(consumer, subject, readDesignatedDirector,
    () => asks.readDirectedCrews(), trackedWork.access?.store(), diagnostics,
    { fleet: () => readLanes(), policyFor: connectionId => trackedWork.access!.policyFor(connectionId) });
  const { handler: spawnHandler, recover: recoverReservations } = composedSpawnHandler({
    starts,
    startStops: liftedStops,
    readDecisionStart: (key, signal) => trackedWork.access?.readDecisionStart?.(key, signal) ?? Promise.resolve({ kind: "clear" }),
    resumeTicket: resumeTicketLookup(sessionTickets, reservations),
    decisionNotice: (parent, source, key, late, wanted) =>
      sendDecisionStartNotice(parent, source, key, late, wanted, crewNotice, reportPrompts, diagnostics),
    accountRefusalFor,
    gatewayStartRefusal,
    paidKeyRefusalFor,
    readPaidModel,
    reservations,
    launchTarget,
    bulkMoves,
    config,
    consumer,
    readParentRoles,
    successor: successors.successor,
    senderIdentity,
    launchRecords,
    diagnostics,
    uplink,
    machineAuthority,
    readSpawnProfile,
    directoryResolver: createDirectoryResolverPort({
      uplink,
      machineAuthority,
      callDeadlineMs: config.spawn.daemonCallTimeoutMilliseconds,
    }),
    agentArgs: options.agentArgs ?? [],
    fenceReadinessTimer: options.fenceReadinessTimer,
    fenceReadinessClock: options.fenceReadinessClock,
  });
  // Connected after `reportPrompts` is built below, so live role changes can submit notices.
  const roleGuideNotifier: { current?: RoleGuideNotifier } = {};
  const notifyRoleChanged: RoleGuideNotifier["onRoleChanged"] = (event) => {
    roleGuideNotifier.current?.onRoleChanged(event);
  };
  const agentRoles = createAgentRolesDisposition(senderIdentity, () => consumer.getRoster({ completedOnly: true }), notifyRoleChanged);
  const directorRoleOptions = { feed: consumer, identities: senderIdentity,
    asks: { readDirectorDesignation: () => readDesignatedDirector() }, published: agentRoles.published, onError: (error: Error) => diagnostics(error) };
  const trackedTeams: { lacks?: (teamKey: string) => Promise<boolean> } = {};
  const lacksTeam = (teamKey: string): Promise<boolean> => trackedTeams.lacks?.(teamKey) ?? Promise.resolve(false);
  const spawnRelay = new SpawnRelay({ updateHeldOn: () => updateHeld() ? hostNodeId : undefined, lacksTeam, director: directorStarts(directorRoleOptions), spawn: spawnHandler, input: inputHandler, feed: consumer, leases, onDiagnostic: diagnostics,
    launchModelsFor: nodeId => uplink?.launchModelsFor(nodeId),
    parentAllowed: (nodeId, paneId, use = "a named parent") => terminals.current?.paneOpenToOthers(nodeId, paneId, use) === true,
    senders: senderIdentity,
    canarySpawnRoot: config.connector?.paths.spawnRoot,
    readSpawnProfile,
    fleet: () => admissionGate.availability() === "unavailable" ? undefined
      : fleetMachines({ hostNodeId, memberNodeIds: machineRegistry.admittedGenerations().keys(), nameFor: machineNameFor,
        isConnected: nodeId => uplink?.hasControlLeg(nodeId) === true }),
    observer: composedInputObserver({ config, daemonClient, uplink, machineAuthority }),
    onBriefLost: (nodeId, occurrenceId, brief) => startupAsks.current?.briefLost(nodeId, occurrenceId, brief),
    onBriefRoleGuideDelivered: (nodeId, occurrenceId, role) => roleGuideNotifier.current?.recordBriefGuideDelivered(nodeId, occurrenceId, role),
  });
  uplink?.useSpawnRelay(spawnRelay);
  uplink?.useMergedPullRequests(createMergedPullRequestsRead(github));
  const onboardingStarts = composeOnboardingStarts(repositoryMaps, reservations, uplink, { relay: spawnRelay, hostNodeId, diagnostics, roster: () => consumer.getRoster() });
  uplink?.useLaneAttempts(after => readSavedAttempts(reservations, seenAgents, after));
  const directoryListingPort = createDirectoryListingPort({
    uplink,
    machineAuthority,
    callDeadlineMs: config.spawn.daemonCallTimeoutMilliseconds,
  });
  const directoryResolverPort = createDirectoryResolverPort({
    uplink,
    machineAuthority,
    callDeadlineMs: config.spawn.daemonCallTimeoutMilliseconds,
  });
  const paneRecentReader = new PaneRecentReader({
    authority: machineAuthority,
    capabilitiesFor: (nodeId) => uplink?.actionCapabilitiesFor(nodeId) ?? [],
    isConnectedFor: (nodeId) => uplink?.hasControlLeg(nodeId) === true,
    listsPane: (nodeId, paneId) => consumer.listsPane(nodeId, paneId),
    callDeadlineMs: config.input.recentReadDeadlineMilliseconds,
  });
  const sessionListReader = new SessionListReader({
    authority: machineAuthority,
    capabilitiesFor: (nodeId) => uplink?.actionCapabilitiesFor(nodeId) ?? [],
    isConnectedFor: (nodeId) => uplink?.hasControlLeg(nodeId) === true,
    callDeadlineMs: config.spawn.daemonCallTimeoutMilliseconds,
    freshCliDeadlineMs: config.spawn.readinessTimeoutMilliseconds,
  });
  const transcripts = composedTranscriptReader({ config, consumer, uplink, machineAuthority, senderIdentity,
    // Before the record's check is composed, a departure's pane is unknown, so it stays the operator's.
    hidesPane: (nodeId, paneId, agentId) => terminals.current?.hidesPane(nodeId, paneId, agentId) ?? true });
  const corpusReading = composedCorpusReading(config, diagnostics);
  const killPort = composedKillPort({ config, consumer, uplink, machineAuthority, timer: options.fenceReadinessTimer, clock: options.fenceReadinessClock });
  const killHandler = new SessionKillHandler({
    onDiagnostic: diagnostics,
    feed: consumer,
    leases,
    port: killPort,
    deadlineMs: config.kill.deadlineMilliseconds,
    inAgentOrder: (nodeId, sessionId, occurrenceId, operation) =>
      inputHandler.runInAgentOrder(nodeId, sessionId, occurrenceId, operation),
    report: {
      port: new RemoteKillObservationPort({
        authority: machineAuthority,
        capabilitiesFor: (nodeId) => uplink?.actionCapabilitiesFor(nodeId),
        budgetMs: config.kill.observationBudgetMilliseconds,
      }),
      feed: consumer,
      captureCapMs: config.kill.captureCapMilliseconds,
      capturesProcessesOnClose: (nodeId) => uplink?.capturesProcessesOnClose(nodeId) === true,
      observationBudgetMs: config.kill.observationBudgetMilliseconds,
      retentionMs: config.kill.reportRetentionMilliseconds ?? config.kill.deadlineMilliseconds,
      maxCapturedProcesses: config.kill.maxCapturedProcesses,
    },
  });
  const reportPrompts: ReportPrompts = new ReportPrompts({ authority: machineAuthority, feed: consumer, leases, input: inputHandler,
    inbox: () => noticesInbox,
    holdsOperatorView: (ownerId: string): boolean => controller.ownsBrowserView(ownerId),
    resolveSender: resolvePromptSender,
    closedLaneCommand: message => reservations?.closedLaneCommand(message),
    diagnostics, now: options.fenceReadinessClock, timer: options.fenceReadinessTimer });
  roleGuideNotifier.current = createRoleGuideNotifier({
    identities: senderIdentity,
    roster: () => consumer.getRoster({ completedOnly: true }),
    reports: reportPrompts,
    diagnostics,
  });
  const inboxAttempts = new ReportAttemptSource(diagnostics);
  const inbox: ReturnType<typeof directorInboxDisposition> = directorInboxDisposition({
    path: statePath + DIRECTOR_INBOX_SUFFIX,
    inboxPredecessors: successors.inboxPredecessors,
    hosted: configuredUplink !== undefined, feed: consumer,
    identities: senderIdentity, asks: { readDirectorDesignation: () => asks.readDirectorDesignation(),
      postInboxAsk: (...args) => asks.postInboxAsk(...args) }, crewFor: nodeId => inboxFleetMachines?.find(row => row.nodeId === nodeId)?.crew,
    attempts: inboxAttempts, onError: error => diagnostics(error),
  });
  void afterOpen(() => { inbox.open(); });
  const messageFleet = { feed: consumer, director: () => asks.readDirectorDesignation(), machines: () => [config.daemon.nodeId, ...machineRegistry.snapshot.admitted.map(member => member.nodeId)],
    successor: successors.successor,
    savedCairnRefs: () => senderIdentity.listRoles().map(row => row.ref),
    savedRole: (ref: AgentRoleRef) => senderIdentity.roleForRef(ref, { explicitOnly: true }),
    // Built at each call: the terminal protection is composed further down.
    hidden: (nodeId: string, paneId: string, agentId: string) => hiddenPanes(terminalRecord, paneProtection)(nodeId, paneId, agentId) };
  const wake = { current: undefined as ReturnType<typeof directorInboxWake> | undefined };
  const messageRouting = { ...messageFleet, inbox, diagnostics, inboxAttempts, hosted: configuredUplink !== undefined };
  const noticesInbox = reportInbox(messageRouting);
  const agentMessageMachines = messageFleet.machines;
  const agentMessages = openAgentMessages(`${statePath}.agent-messages.sqlite`, {
    successor: successors.successor,
    routeHeld: message => routeHeldMessage(messageRouting, message),
    mayWrite: (message, target) => mayStillType(messageFleet, message, target),
    feed: consumer, leases, input: inputHandler, holderOf: (nodeId, sessionId) => machineAuthority.holderOf(nodeId, sessionId),
    holdsOperatorView: ownerId => controller.ownsBrowserView(ownerId), diagnostics,
    machines: agentMessageMachines, afterOpen: defer,
  });
  // A message between agents counts as its lane's report, however the host delivers it.
  const { messageSources, messageWaiting } = laneMessages(agentMessages, inboxAttempts);
  void afterOpen(() => { laneAutoClose = new LaneAutoClose({ feed: consumer, reports: reportPrompts, messageSources, reservations, leases, input: inputHandler, port: killPort,
    restClosed: (node, occurrence) => agentRests?.act(node, occurrence, "closed-lane"),
    diagnostics, departureDeadlineMs: config.kill.deadlineMilliseconds, timer: options.fenceReadinessTimer }); });
  const checkStartPane = composeStartPaneCheck(machineAuthority, launchGeneration, config.input.deliveryTimeoutMilliseconds,
    options.fenceReadinessClock, options.fenceReadinessTimer);
  const terminalView = createTerminalView({ record: terminalRecord, authority: machineAuthority, paneSources,
    resizeDeadlineMs: (nodeId) => inputCallDeadlineMs(config.input.daemonCallDeadlineMilliseconds,
      uplink?.actionDispatcher.transitAllowanceFor(nodeId)),
    fenceTimer: options.fenceReadinessTimer,
    sizeFor: (nodeId, paneId, asked) => pinnedSizes.sizeFor(nodeId, paneId, asked),
    forgetSizes: (nodeId, paneId) => {
      paneSizing.forgetPane(nodeId, paneId);
      if (nodeId === config.daemon.nodeId) localAppliedPaneGeometry?.forget(paneId);
    },
    resizeStream: (target, geometry) => { uplink?.resizeObservation(target, geometry); },
    reconcile: (nodeId) => { void terminals.current?.reconcile(nodeId); },
    stream: { maxQueueBytes: config.attach.maxQueueBytes,
      stalledSendTimeoutMs: config.attach.stalledSendTimeoutMilliseconds,
      maxFrameRingBytes: config.attach.maxFrameRingBytes,
      rebaselineTimeoutMs: config.attach.rebaselineTimeoutMilliseconds },
    readDeadlineMs: config.input.recentReadDeadlineMilliseconds, diagnostics });
  const controller = new FeedLeaseRouterController(consumer, leases, diagnostics, {
    terminalView,
    leaseResumeWindowMs: config.lease.resumeWindowMilliseconds,
    paneSources,
    paneAttachOptions: {
      maxQueueBytes: config.attach.maxQueueBytes,
      stalledSendTimeoutMs: config.attach.stalledSendTimeoutMilliseconds,
      maxFrameRingBytes: config.attach.maxFrameRingBytes,
      rebaselineTimeoutMs: config.attach.rebaselineTimeoutMilliseconds,
    },
    inputHandler,
    sessionCommandRecords: senderIdentity,
    reportPrompts,
    resolvePromptSender,
    resizeHandler: paneSizing.resizeHandler,
    forgetHandler,
    renameHandler,
    parentHandler,
    ticketHandler,
    restartHandler,
    ...corpusHandlers,
    spawnHandler,
    readSpawnProfile,
    lacksTeam,
    startRole: () => operatorStartRole(directorRoleOptions),
    killHandler,
    orchestratorStop: { identities: senderIdentity, machines: () => agentMessageMachines(), asks: {
      readDirectorDesignation: () => asks.readDirectorDesignation(),
      readDirectedCrews: () => asks.readDirectedCrews(),
      crewTakenOff: agents => asks.crewTakenOff(agents),
    } },
    startRelease: reservations,
    listStuckStarts: reservations?.listStuckStarts.bind(reservations),
    checkStartPane,
    answerHandler,
    directoryListingPort,
    directoryResolverPort,
    ...corpusReading,
    corpusPublication,
    paneRecentReader,
    sessionListReader,
    transcriptReader: transcripts.reader,
    ...composedGlossary(config, cairnStateDirectory, diagnostics),
  });
  const paneProtection = new TerminalProtection({ record: terminalRecord, feed: consumer, authority: machineAuthority,
    holdsLiveOperator: ownerId => controller.holdsLiveOperator(ownerId), diagnostics,
    listDeadlineMs: config.input.recentReadDeadlineMilliseconds, timer: options.fenceReadinessTimer });
  terminals.current = paneProtection;
  controller.useTerminalProtection(paneProtection);
  machineAuthority.usePaneWriteCheck((nodeId, paneId, ownerId, action) => paneProtection.writeAllowed(nodeId, paneId, ownerId, action));
  consumer.onPaneEnded(event => { if (!updateHeld()) void paneProtection.reconcile(event.nodeId); });
  const terminalOperator = createTerminalOperator({
    record: terminalRecord, protection: paneProtection, authority: machineAuthority,
    resolveFolder: (nodeId, path, requestId) => directoryResolverPort.lookUp({ type: "directory.resolve", requestId, nodeId, path }),
    openDeadlineMs: config.spawn.daemonCallTimeoutMilliseconds, fenceTimer: options.fenceReadinessTimer,
    inputDeadlineMs: (nodeId) => inputCallDeadlineMs(config.input.daemonCallDeadlineMilliseconds,
      uplink?.actionDispatcher.transitAllowanceFor(nodeId)),
    // The runner's own close does not pass here.
    closeRefusal: id => machineUpdates.current?.isGoing(id) === true
      ? { code: "validation-failed", message: UPDATE_RUNNING_CLOSE } : undefined,
    stopUpdate: id => machineUpdates.current?.stop(id),
  });
  const laneFinishedNotices = startAfterOpen(() => new LaneFinishedNotices({ feed: consumer, reports: reportPrompts, messageSources,
    messageWaiting, timer: options.fenceReadinessTimer,
    restNotice: (node, occurrence) => agentRests?.act(node, occurrence, "notified-parent"),
    restShellExpired: (node, occurrence, at) => agentRests?.heldShellExpired(node, occurrence, at),
    readApiErrorTurn: (nodeId, occurrenceId) => retries.current?.finishedTurn(nodeId, occurrenceId) ?? "fine" }));
  let acceptingUsage = true;
  const pageOrigin = configuredPageOrigin(config.sidecar, config.tunnel?.browserHostname);
  const publicPageOrigin = configuredPublicBrowserOrigin(config.sidecar.allowedOrigins, config.tunnel?.browserHostname);
  const currentReviewAdmission = (nodeId: string) => {
    if (admissionGate.availability() !== "available") return undefined;
    const member = machineRegistry.snapshot.admitted.find(candidate => candidate.nodeId === nodeId);
    return member === undefined ? null : { owner: askOwner(member)!, generation: member.credentialGeneration };
  };
  const currentAskOwner = (nodeId: string) => currentReviewAdmission(nodeId)?.owner;
  const readReviewHistory = hostReviewReadFor(uplink, config, hostNodeId);
  const reviewMembers = (postingMember: { nodeId: string; owner: string }) => selectReviewMembers(postingMember, {
    hasConnection: nodeId => uplink?.controlProtocolFor(nodeId) !== undefined,
    offeredCapabilitiesFor: nodeId => uplink?.offeredCapabilitiesFor(nodeId) ?? [],
    admittedMembers: () => admissionGate.availability() === "available"
      ? machineRegistry.snapshot.admitted.map(candidate => ({ nodeId: candidate.nodeId, owner: askOwner(candidate)! }))
      : undefined,
    hostStoreConfigured: readReviewHistory !== undefined,
    preferredNodeId: config.reviewHistory?.dataHostNodeId,
  });
  const trackedStore: { current?: () => TrackedWorkStore | undefined } = {};
  const asks = operatorAskDisposition(asksPath, { origin: pageOrigin, hostNodeId }, configuredUplink !== undefined,
    askAnswerDelivery(consumer, leases, inputHandler, currentAskOwner,
      diagnostics, () => asks.readDirectedCrews(), successors),
    memberReviewRoundPort(machineAuthority, currentReviewAdmission, uplink?.reviewRoundCheckpoint.bind(uplink),
      REVIEW_ROUND_DEADLINE_MS, error => diagnostics(error instanceof ReviewLookupUnavailable ? error.message : "Review receipt delivery failed"),
      { readHostReview: readReviewHistory, reviewMembers }),
    nodeId => nodeId === hostNodeId || machineRegistry.snapshot.admitted.some(member => member.nodeId === nodeId), `${statePath}.operator-ask-output`,
    { configured: config.sidecar.directorCopyCrews, holders: crewHolders(consumer),
      knownRepositories: ticked => knownCrewRepositories(ticked, consumer, trackedStore.current?.(), error => diagnostics(error)),
      repositoryNames: () => storedRepositoryNames(trackedStore.current?.()) },
    terminalOperator.checkFolder,
    { ready: () => sentImages?.waitUntilReady() ?? Promise.resolve(), afterOpen: defer });
  void whileHeld(() => { try { asks.openOutputs(); } catch (error) { diagnostics(error); } });
  const faultReports = { asks, admission: currentReviewAdmission, nameOf: (nodeId: string) => machineNameFor(nodeId) ?? nodeId, onError: diagnostics };
  void afterOpen(() => { roleFaultAlerts.current = startRoleFaultAlerts({ nodeId: hostNodeId, number: options.hostNumber, since: options.hostSince }, faultReports); });
  gatewayRefusalAlerts.current = new GatewayRefusalAlerts({ ...faultReports, closedBy: judgeByHostRecord(statePath, options.stateEnvironment ?? process.env, () => machineReports.written()), announced: () => {
    const fleet = fleetModelGateway.modelGatewayFor();
    return fleet?.mode === "gateway" ? { machine: fleet.gatewayNodeId, number: fleet.recorded?.number } : undefined;
  } });
  reportNoDirectedCrews(config.sidecar, configuredUplink !== undefined, asks, diagnostics);
  const runOptions = { database: asks.openDatabase, outputs: asks.openOutputs, record: terminalRecord, protection: paneProtection,
    authority: machineAuthority, terminal: terminalOperator, deadlineMs: config.spawn.daemonCallTimeoutMilliseconds,
    diagnostics, timer: options.fenceReadinessTimer };
  const askRuns = createAskRuns(runOptions);
  const updates = machineUpdates.current = createMachineUpdates({ ...runOptions, reportedBuilds, hostBuild: options.releaseBuild,
    updateFor, onFailedChange: nodeId => consumer.restateStatuses([nodeId]),
    onBusyChange: nodeId => consumer.restateStatuses([nodeId]),
    moving: updateHoldReader(options.stateEnvironment ?? process.env, diagnostics),
    onMoveChange: () => consumer.restateStatuses(consumer.availability().keys()),
    admitted: () => fleetStateReadable && !updateHeld() ? new Set(machineRegistry.admittedGenerations().keys()) : undefined,
    opensTerminals: nodeId => uplink?.actionCapabilitiesFor(nodeId).includes("terminal.run") === true,
    runsCommands: nodeId => uplink?.offeredCapabilitiesFor(nodeId).includes("terminal.run") === true,
    installedKinds: nodeId => {
      const presence = uplink?.agentCliPresenceFor(nodeId);
      return SUPPORTED_AGENT_KINDS.filter(kind => presence?.[kind] === "present");
    },
    machineStatus: nodeId => {
      const presence = uplink?.agentCliPresenceFor(nodeId);
      const build = reportedBuilds.get(nodeId);
      return { status: uplink?.hasControlLeg(nodeId) === true ? "feed-available" : "feed-unavailable",
        rosterComplete: consumer.listedAgents(nodeId) !== undefined,
        ...(build === undefined || !/^[a-f0-9]{40}$/u.test(build) ? {} : { build }),
        ...(presence === undefined ? {} : { agentCliPresence: presence }) };
    } });
  const stopUpdateRoster = consumer.onRosterComplete(nodeId => updates.statusChanged(nodeId));
  const stopUpdateStatus = consumer.subscribe(({ nodeId, message }) => {
    if (message.type === "agent.feed.status") updates.statusChanged(nodeId);
  });
  paneProtection.useRunHolds({
    holds: terminalId => askRuns.holds(terminalId) || updates.holds(terminalId),
    mayClose: terminalId => askRuns.mayClose(terminalId) || updates.mayClose(terminalId),
  });
  void afterOpen(() => { askRuns.resume(); updates.resume(); });
  const receiptChecks = { database: asks.openDatabase, identities: senderIdentity, onError: (error: unknown) => diagnostics(error) };
  const geminiUsageAction = "balancer.accounts";
  const dispatchGeminiUsage: Parameters<typeof createGeminiUsage>[0]["dispatch"] = async (request) => {
    const gatewayNodeId = config.modelRelay!.gatewayNodeId;
    const outcome = machineAuthority.dispatch(
      gatewayNodeId,
      { sessionKey: { nodeId: gatewayNodeId, sessionId: "gemini-usage" }, ownerId: "sidecar-gemini-usage", epoch: 0 },
      geminiUsageAction,
      uplink?.supportsResetAccountIds(gatewayNodeId) === true ? { ...request, resetAccountIds: true } : request,
      // No reply waits for this; a slow read lands in the cache.
      { deadline: Deadline.after(PROVIDER_ACCOUNTS_DEADLINE_MILLISECONDS, monotonicNowMs), mutation: false },
    );
    if (outcome.kind === "refused") throw new Error("Gemini usage read refused.");
    const { settlement } = await outcome.settled;
    if (settlement.outcome !== "ok") throw new Error("Gemini usage read failed.");
    return settlement.result;
  };
  const readGeminiUsage = createGeminiUsage({
    ...geminiResetClock(options.resetNewsIO?.now),
    onDiagnostic: diagnostics,
    gateway: () => {
      const relay = config.modelRelay;
      return relay?.balancers.includes("gemini") === true
        ? { capabilities: uplink?.actionCapabilitiesFor(relay.gatewayNodeId) ?? [] } : undefined;
    },
    dispatch: dispatchGeminiUsage,
  });
  const readMuseUsage = createMuseUsage(
    () => {
      const relay = config.modelRelay;
      return relay?.balancers.includes("gemini") === true && uplink?.supportsMuseUsage(relay.gatewayNodeId) === true
        ? relay.gatewayNodeId : undefined;
    },
    async (nodeId, request, budgetMs) => {
      const deadline = Deadline.after(budgetMs, monotonicNowMs);
      const held = await gatewayPause.begin("muse-usage", budgetMs);
      if (held === undefined) return { status: "unavailable", reason: "moving" };
      let ended: true | undefined;
      try {
        if (uplink?.supportsMuseUsage(nodeId) !== true) return { status: "unavailable", reason: "not-in-gateway" };
        const outcome = machineAuthority.dispatch(
          nodeId,
          { sessionKey: { nodeId, sessionId: "muse-usage" }, ownerId: "sidecar-muse-usage", epoch: 0 },
          geminiUsageAction, request, { deadline, mutation: false, onSent: held.left },
        );
        if (outcome.kind === "refused") return { status: "unavailable", reason: "unreachable" };
        const { settlement } = await outcome.settled;
        if (settlement.cause === "reply" && settlement.outcome === "ok") ended = true;
        if (settlement.outcome === "ok") return settlement.result;
        diagnostics(`muse usage: action ${settlement.outcome} (${settlement.cause})`);
        return { status: "muse-usage", muse: { status: "unavailable", reason: "failed" } };
      } finally {
        held.end(ended);
      }
    },
    diagnostics,
  );
  const resetNews = new ResetNews({
    ...options.resetNewsIO,
    path: `${statePath}${RESET_NEWS_SUFFIX}`,
    enabled: () => configuredUplink !== undefined && config.sidecar.resetNews !== false,
    resetPosts: config.sidecar.resetPosts,
    accounts: async () => {
      const gemini = await readGeminiUsage.readAccountPresence();
      const { claude, codex } = providerUsage.read().providers;
      return {
        presence: {
          ...(claude.status === "fresh" ? { claude: claude.accounts.length > 0 } : {}),
          ...(codex.status === "fresh" ? { codex: codex.accounts.length > 0 } : {}),
          ...(gemini.status === "available" && gemini.accounts.status === "read" && !gemini.accounts.stale
            ? { gemini: gemini.accounts.rows.length > 0 } : {}),
          ...(claude.status === "unconfigured" ? { claude: false } : {}),
          ...(codex.status === "unconfigured" ? { codex: false } : {}),
          ...(gemini.status === "not-installed" ? { gemini: false } : {}),
        },
        museCatalogs: museResetPresence(uplink),
        samples: resetSamples(codex, readGeminiUsage.cachedResetAccounts()),
        codexWeeks: codex.status === "fresh" ? codex.accounts.map(({ displayLabel, weekly }, index) => {
          const label = displayLabel ?? `Codex ${index + 1}`;
          return weekly.status === "available" && !weekly.stale
            ? `${label}: ${100 - Math.round(weekly.percentUsed)}% left` : `${label}: weekly use unread`;
        }) : [],
      };
    },
    post: (key, text, confirmation) => inbox.postResetNotice(key, config.daemon.nodeId, text, confirmation),
    onError: error => diagnostics(error),
  });
  const readUsageSnapshot = () => resetUsageSnapshot(providerUsage.read(), resetNews.read());
  const workflowChanges = workflowChangeDisposition({
    path: `${statePath}.workflow-changes.sqlite`,
    hosted: configuredUplink !== undefined, feed: consumer, identities: senderIdentity,
    onError: error => diagnostics(error),
  });
  readDesignatedDirector = () => asks.readDirectorDesignation();
  readSwitchDatabase = asks.openDatabase;
  defer(() => consumer.restateSuccessorParents());
  const stopDirectorRoleGuide = asks.onDirectorChange((change) => {
    roleGuideNotifier.current?.onDirectorChanged(change);
  });
  void afterOpen(() => { startupAsks.current = startupAsksFor(configuredUplink !== undefined, {
    feed: consumer, asks, reports: reportPrompts, timer: options.fenceReadinessTimer,
    restAsked: (node, occurrence) => agentRests?.act(node, occurrence, "asked-at-startup"),
    readScreen: (nodeId, paneId, lines) => answerPort.readPane(nodeId, paneId, lines),
    owner: currentAskOwner,
    crew: nodeId => inboxFleetMachines?.find(row => row.nodeId === nodeId)?.crew,
    directorNode: () => asks.readDirectorDesignation()?.ref.node,
    inFleet: nodeId => !fleetStateReadable || nodeId === config.daemon.nodeId
      || machineRegistry.snapshot.admitted.some(member => member.nodeId === nodeId),
    onError: error => diagnostics(error.message),
  }); });
  const railGroups = createRailGroupsDisposition(asks.openDatabase, consumer,
    configuredUplink !== undefined, diagnostics, defer);
  const vaultDirectory = cairnStateDirectory;
  const linearVault = linearConnectionsVault(vaultDirectory);
  const linearQuota = new LinearQuota(() => new Date());
  const fleetStampSources = { hostNodeId, hostHasUplink: uplink !== undefined, hostHasConnector: config.connector !== undefined, protocolOf: (nodeId: string) => uplink?.controlProtocolFor(nodeId) };
  const readLanes = fleetReader(consumer, fleetStampSources, machineNameFor);
  const readBoardLanes = fleetReader(consumer, fleetStampSources, machineNameFor, { screenOnly: true });
  const recordKeelSource = (repository: string) => repositories?.record(repository, new Date().toISOString());
  const buildTokens = buildTokenSourcesFor(uplink, machineAuthority, sessionTickets);
  const waitingPullRequests = new WaitingPullRequests();
  const boardAgents: { current?: PullRequestAgents | undefined } = {};
  const decisions = () => readDesignDecisionsInForce(asks.openDatabase, diagnostics);
  const decisionCache = designDecisionReadings(statePath, diagnostics, () => hold !== undefined || shuttingDown);
  const directorPane = () => directorNoticeTarget(consumer, readDesignatedDirector());
  const decisionCompliance = designDecisionCompliance({
    decisions,
    cache: decisionCache, diagnostics, drain: work => drainWithin(work, options.drainTimer),
  });
  const boardReaders: BoardPassReaders = { fleet: readBoardLanes, sessions: sessionTickets, starts: reservations, agents: () => boardAgents.current?.reader(), questions: () => {
    const database = asks.openDatabase();
    // A host without an uplink keeps no asks store, so no question can be open there.
    return database !== undefined ? openTicketAsks(database) : configuredUplink === undefined ? [] : undefined;
  } };
  let verificationPacketsStore: VerificationPacketsStore | undefined;
  const verificationPackets = () => shuttingDown ? undefined : verificationPacketsStore;
  const trackedWork = await startTrackedWork({ afterOpen: defer, catchUpOnStart: updateHeld(), decisionCompliance, verificationPackets,
    pullDecisions: { decisions, cache: decisionCache, authors: subject => boardAgents.current?.authorFamilies(subject) ?? [] }, decisionNotices: designDecisionNotices({ statePath, decisions, recipients: crewNotice, reports: reportPrompts, diagnostics }),
    lifts: liftedStops, onPullReading: (repository, number, reading) => waitingPullRequests.record(repository, number, reading), readReviewHistory, buildTokens, onKeelSource: recordKeelSource, onReviewsStored: () => repositoryMaps?.refile(), config, statePath, diagnostics, github, quota: linearQuota, linearVault, linearWebhookVault: linearWebhooksVault(vaultDirectory),
    board: boardReaders, checkWakeAgents: () => boardAgents.current?.reader({ readOnly: true }),
    directorSweep: {
      director: () => readDesignatedDirector()?.ref ?? null,
      crews: () => asks.readDirectedCrews(),
      orchestrator: (agent) => {
        const recipient = orchestratorWakeRecipients(messageRouting, senderIdentity).find((candidate) => {
          const target = candidate.target();
          return target?.nodeId === agent.nodeId && target.occurrenceId === agent.message.occurrenceId;
        });
        if (recipient === undefined) return undefined;
        const status = consumer.locateOccurrence(agent.nodeId, agent.message.occurrenceId)?.agentStatus;
        if (status === undefined) return undefined;
        if (!orchestratorIdle(agent.message, status)) return { kind: "active" };
        const unread = inbox.hostInbox.openEntriesForWake(recipient).filter(({ entry }) => entry.readAt == null).map(({ key }) => key);
        return { kind: "idle", unread };
      },
      write: (director, id, text) => {
        const node = config.daemon.nodeId;
        const result = postHostNotice(inbox, { kind: "director", ref: director }, { kind: "cairn", node, value: NOTICE_SENDER }, id, text);
        return result.kind === "entry" ? "stored" : result.kind === "error" ? `${result.code}: ${result.detail}` : result.kind;
      },
    },
    keelNotices: { reports: reportPrompts, onLaneList: (listener) => consumer.onRosterComplete(listener), fleet: readLanes, director: { crews: () => asks.readDirectedCrews(), pane: directorPane },
      ready: { notices: config.sidecar.readyTicketNotices, asks: (after) => {
        const database = asks.openDatabase();
        // A host without an uplink keeps no asks store, so nothing can be asked there.
        return database !== undefined ? ticketAskStates(database, after) : configuredUplink === undefined ? [] : undefined;
      } } } });
  const pullCompliance = trackedWork.pullCompliance!;
  const { read: pullDesignDecision, decisionsHash } = pullCompliance;
  trackedStore.current = () => trackedWork.access?.store();
  const rulings = operatorRulingDisposition(
    statePath,
    uplink !== undefined,
    receiptChecks,
    undefined,
    createRulingWorkClosed({
      lookUpTicket: trackedWork.lookUpTicket,
      trackedStore: () => trackedWork.access?.store(),
      connections: () => trackedWork.access?.connections ?? [],
      onError: error => diagnostics(error),
    }),
  );
  const openPullsLoop = composeReadinessOpenPulls(github, readinessOpenPulls, () => trackedWork.access?.store(),
    trackedWork.access?.readPullNow, readReviewHistory, githubAppsVault(vaultDirectory), diagnostics, decisionsHash);
  void afterOpen(() => { judgeRecordedStarts(starts, () => trackedWork.access, sessionTickets, reservations, liftedStops, diagnostics); });
  trackedTeams.lacks = trackedWork.lacksTeam;
  void afterOpen(() => { seedRepositories(repositories, trackedWork.access?.store()); });
  let restWork: TicketStamps | undefined;
  const stopReviewStamps = startAfterOpen(() => startReviewStamps({ store: () => trackedWork.access?.store(), ready: () => trackedWork.access?.readyTickets?.() ?? new Set(),
    feed: { setTicketStamps: stamps => { restWork = stamps; consumer.setTicketStamps(stamps); } },
    staleAfterMs: (connectionId, itemId) => trackedWork.access?.policyFor(connectionId, itemId).staleAfterMs ?? null,
    onError: (error) => diagnostics(error) }));
  const lookupsStopping = new AbortController();
  const [readPullForStops, mergeCheck] = composeStopsPullReader(github, readReviewHistory, () => trackedWork.access?.store(), liftedStops, waitingPullRequests, lookupsStopping.signal, diagnostics, pullDesignDecision, verificationPackets, {
    app: (owner, accountId) => storedCheckAppId(githubAppsVault(vaultDirectory), owner, accountId),
    switchEnabled: (repositoryId) => liftedStops.mergeStops(repositoryId),
    kept: (subject) => readinessOpenPulls.observeDecisions(decisionsHash()) === "saved" ? readinessOpenPulls.keptAnswer(subject) : undefined,
    decisionsHash,
  });
  const repositorySources = { fleet: readLanes, tracked: () => trackedWork.access };
  const githubLookups = { reader: github, allows: (repository: string) => allowsRepository(repository, repositorySources),
    stopping: lookupsStopping.signal, diagnostics };
  const lookUpPullRequest = createPullRequestLookUp(githubLookups);
  const lookUpCommit = createCommitLookUp(githubLookups);
  const pullRequestAgents = new PullRequestAgents({
    path: `${statePath}${PULL_REQUEST_AGENTS_SUFFIX}`, afterOpen: defer, hosted: configuredUplink !== undefined, feed: consumer,
    fleet: readLanes, tracked: () => trackedWork.access, sessions: sessionTickets, lookUp: lookUpPullRequest,
    onError: error => diagnostics(error),
    successor: successors.successor,
  });
  boardAgents.current = agentsForBoard(pullRequestAgents, configuredUplink);
  defer(() => {
    const store = trackedWork.access?.store();
    if (store === undefined || configuredUplink === undefined) return;
    const stamp = stampCheck(fleetStampSources);
    const startupOpen = (node: string, message: AgentStateMessage) =>
      startupAsks.current?.hasOpenAsk(node, message.agentId, message.occurrenceId) === true;
    agentRests = startAgentRests({ store: store.agentRests, feed: consumer, onError: diagnostics,
      shellExpired: (node, message) => laneFinishedNotices()?.shellExpired(node, message) === true,
      startupOpen,
      decide: (nodeId, message, at, hasChild) => {
        const agent = { nodeId, message };
        const ticket = message.ticket?.status === "known" ? message.ticket.key.toUpperCase() : undefined;
        const tracked = ticket === undefined ? undefined : restWork?.restWork?.get(ticket);
        const pulls = pullRequestAgents.restPulls(agent, tracked?.pulls ?? [], stamp(nodeId) === undefined).flatMap(address => {
          const read = confirmedPrStatus(store.readPullRequestStatus([address]));
          if (read?.snapshot.state !== "open" || at - Date.parse(read.readAt) > PR_STATUS_MAX_AGE_MS) return [];
          return [{ ...read.snapshot, address: `${read.snapshot.repositoryRef.externalId}${address.slice(address.lastIndexOf("#"))}`.toLowerCase() }];
        });
        const orchestrator = roleOf(agent) === "orchestrator";
        const ref = stableAgentRef({ ...message, nodeId });
        const unread = () => ref !== undefined && inbox.hostInbox.openEntriesForWake({ ref }).some(({ entry }) => entry.readAt == null);
        if (!(orchestrator ? hasChild || unread() : tracked?.started || message.ticketFinished === true || pulls.length > 0)) return;
        if (startupOpen(nodeId, message)) return "startup-question";
        if (message.state === "starting") return;
        if (message.state === "question" || message.state === "blocked") return "permission-question";
        if (message.lastTurn?.error !== undefined) return "api-error";
        if (pulls.some(pull => pull.checksActivity === "running")) return "checks-running";
        if (pulls.some(pull => pull.checksActivity === "idle" && store.agentRests.checksSettled(pull.address, pull.headOid))) return "checks-finished";
        return (ticket === undefined ? undefined : boardRestReason(store.agentRests.boardStop(ticket))) ?? "no-reason-known";
      },
    });
  });
  // One for Settings and the director's tool.
  const providerEndpoints = createProviderEndpointsDispatch({ pause: gatewayPause, relay: config.modelRelay, authority: () => machineAuthority, uplink: () => uplink });
  const providerKeys = createProviderKeysDispatch({ pause: gatewayPause, relay: config.modelRelay, authority: () => machineAuthority, uplink: () => uplink });
  const transportReports = createTransportReports(asks.openDatabase, diagnostics);
  const compactPresses = new CompactPresses({ feed: consumer, identities: senderIdentity, leases,
    holderOf: (nodeId, sessionId) => machineAuthority.holderOf(nodeId, sessionId),
    holdsOperatorView: ownerId => controller.ownsBrowserView(ownerId),
    input: inputHandler, authority: machineAuthority,
    capabilitiesFor: nodeId => uplink?.actionCapabilitiesFor(nodeId) ?? [],
    isConnected: nodeId => uplink?.hasControlLeg(nodeId) === true,
    diagnostics });
  consumer.setCompactPresses((nodeId, sessionId) => compactPresses.view(nodeId, sessionId));
  const { laneModelSettings, reviewModelSettings } = composeModelSettings(options.laneTemplatesPath, config, uplink, diagnostics);
  const router = new MessageRouter({
    dispositions: {
      ...controller.createDispositionTable(inbox, inbox.agentInbox),
      "fleet-agents-request": fleetAgentsDisposition({ ...messageFleet, identities: senderIdentity, inbox: inbox.hostInbox, diagnostics }),
      "agent.previous-conversation.request": previousConversationDisposition({
        feed: consumer, identities: senderIdentity, directPredecessor: successors.directPredecessor, reader: transcripts.reader, diagnostics,
        isHiddenNow: (nodeId, sessionId, agentId) => {
          const rows = terminalRecord.rows(nodeId);
          return rows === undefined ? undefined : (agentId.length > 0 && rows.some(row => row.terminalId === agentId))
            || consumer.getRoster().some(entry => entry.nodeId === nodeId && (entry.message.sessionId === sessionId || (agentId.length > 0 && entry.message.agentId === agentId)) && paneProtection.hidesPane(nodeId, entry.message.paneId, entry.message.agentId));
        },
      }),
      "workflow-change.request": workflowChanges,
      "pull-request-agent.request": pullRequestAgents.disposition,
      "pull-request-agent.find": pullRequestFindDisposition({ agents: pullRequestAgents, find: createOpenPullRequestFind(githubLookups),
        tracked: () => trackedWork.access, fleet: readLanes, onError: error => diagnostics(error) }),
      "operator.ask.request": asks,
      "design-decision.request": designDecisionDisposition({ database: asks.openDatabase, feed: consumer, identities: senderIdentity,
        lookUp: trackedWork.lookUpTicket, trackedStore: () => trackedWork.access?.store(), lacksTeam: trackedWork.lacksTeam,
        postQuestion: asks.postDecisionAsk, onError: error => diagnostics(error) }),
      "receipt-check.request": receiptCheckDisposition(receiptChecks),
      ...askRuns.dispositions,
      ...updates.dispositions,
      "operator.ruling.request": rulings,
      "agent.command.request": agentCommandDisposition({ feed: consumer, identities: senderIdentity, asks, leases,
        holderOf: (nodeId, sessionId) => machineAuthority.holderOf(nodeId, sessionId),
        holdsOperatorView: (ownerId) => controller.ownsBrowserView(ownerId),
        input: inputHandler, authority: machineAuthority,
        capabilitiesFor: (nodeId) => uplink?.actionCapabilitiesFor(nodeId) ?? [],
        isConnected: (nodeId) => uplink?.hasControlLeg(nodeId) === true,
        diagnostics }),
      "agent.message.request": agentMessageDisposition({ ...messageRouting, messages: agentMessages,
        tryUrgent: (ref, id) => wake.current?.tryUrgent(ref, id) ?? Promise.resolve("pending") }),
      "agent.compact.request": agentCompactDisposition(compactPresses),
      "agent.restarts.request": agentRestartsDisposition({
        authority: machineAuthority,
        capabilitiesFor: (nodeId) => uplink?.actionCapabilitiesFor(nodeId) ?? [],
        isConnectedFor: (nodeId) => uplink?.hasControlLeg(nodeId) === true,
        members: () => [hostNodeId, ...machineRegistry.admittedGenerations().keys()],
        callDeadlineMs: config.spawn.daemonCallTimeoutMilliseconds,
        diagnostics,
      }),
      "lane.copies.request": laneCopiesDisposition({
        authority: machineAuthority,
        capabilitiesFor: (nodeId) => uplink?.actionCapabilitiesFor(nodeId) ?? [],
        isConnectedFor: (nodeId) => uplink?.hasControlLeg(nodeId) === true,
        members: () => fleetStateReadable ? [hostNodeId, ...machineRegistry.admittedGenerations().keys()] : undefined,
        callDeadlineMs: config.spawn.daemonCallTimeoutMilliseconds,
        diagnostics,
      }),
      "director.role.request": directorRoleDisposition({ ...directorRoleOptions, onRoleChanged: notifyRoleChanged }),
      "agent.pane-size.set": operatorPaneSizeDisposition({ pinned: pinnedSizes, onError: (error) => diagnostics(error),
        sizeChanged: (nodeId, paneId) => paneSizing.sizeChanged(nodeId, paneId) }),
      "director.pane-size.request": directorPaneSizeDisposition({ ...directorRoleOptions, pinned: pinnedSizes,
        sizeChanged: (nodeId, paneId) => paneSizing.sizeChanged(nodeId, paneId) }),
      "director.crew.request": directorCrewDisposition({ feed: consumer, identities: senderIdentity, asks,
        crewFor: nodeId => inboxFleetMachines?.find(row => row.nodeId === nodeId)?.crew, onError: error => diagnostics(error),
        repositoryNames: () => storedRepositoryNames(trackedWork.access?.store()) }),
      "repository.rename.request": repositoryLinkDisposition({ github, reviews: readReviewHistory, changed: () => trackedWork.access?.readRepositoryNames?.(),
        stopping: lookupsStopping.signal, onError: error => diagnostics(error) }),
      "tracked-work.lifted-stops.get": liftedStopsDisposition({ store: liftedStops, starts, waitingPullRequests: () => waitingPullRequests.list(), onError: error => diagnostics(error),
        mayRead: (context, paneId) => mayReadLiftedStops(context, paneId, { feed: consumer, identities: senderIdentity, asks }) }),
      "director.startup-asks.request": directorStartupAsksDisposition({
        checkDirector: (context, paneId) => checkNamedDirector(context, paneId, { feed: consumer, identities: senderIdentity, asks }),
        readAsks: asks.readStartupAskWords,
        onError: error => diagnostics(error),
      }),
      "gateway.pause.request": gatewayPauseDisposition({ pause: gatewayPause, onError: error => diagnostics(error) }),
      "gateway.move.agents.request": gatewayMoveAgentsDisposition({ feed: consumer, routesFor: nodeId => uplink?.launchRoutesFor(nodeId),
        members: () => fleetStateReadable ? [hostNodeId, ...machineRegistry.admittedGenerations().keys()] : undefined }),
      "director.gateway.request": directorGatewayDisposition({
        checkDirector: (context, paneId) => checkNamedDirector(context, paneId, { feed: consumer, identities: senderIdentity, asks }),
        dispatch: providerEndpoints,
        record: line => diagnostics(line),
        onError: error => diagnostics(error),
      }),
      "review-model-settings.request": reviewModelSettingsDisposition(reviewModelSettings,
        (context, paneId) => checkNamedDirector(context, paneId, { feed: consumer, identities: senderIdentity, asks })),
      "lane-model-settings.request": laneModelSettingsDisposition(laneModelSettings,
        (context, paneId) => checkNamedDirector(context, paneId, { feed: consumer, identities: senderIdentity, asks })),
      "fleet.machine.name.set": { kind: "handler", async handle({ nodeId, name, requestId }, context) {
        const localHost = context.setupHostCurrent?.() === true;
        const browserOperator = isLiveOperator(context) && consumer.availability().has(nodeId);
        if ((!localHost && !browserOperator) || context.socketOpen?.() === false) {
          context.send({ type: "error", code: "unauthorized", requestId, message: "Machine name change denied" });
          return;
        }
        const trimmedName = name.trim();
        if ((localHost || trimmedName !== "") && !machineNameSchema.safeParse(trimmedName).success) {
          context.send({ type: "error", code: "validation-failed", requestId, message: "Invalid machine name" });
          return;
        }
        const outcome = await fleetReloader.setOperatorMachineName(nodeId, trimmedName, context.setupHostCurrent)
          .catch((error: unknown) => {
            if (!(error instanceof RevocationStateIndeterminateError)) throw error;
            return "unconfirmed" as const;
          });
        if (outcome === "unconfirmed") {
          context.send({ type: "error", code: "delivery-unconfirmed", requestId, message: "Rename may have been saved. Check Fleet Settings." });
          return;
        }
        if (outcome !== "saved") {
          const unknownNode = localHost && outcome === "not-found";
          context.send({ type: "error", code: unknownNode ? "not-found" : "unauthorized", requestId,
            message: unknownNode ? "Unknown machine node ID." : "Machine name change denied" });
          return;
        }
        consumer.restateStatuses(consumer.availability().keys(), true);
        context.send({ type: "fleet.machine.name.saved", requestId });
      } },
      "transport.drop": transportReports.disposition,
      "fleet.rail-groups.request": railGroups.disposition,
      ...terminalOperator.dispositions,
      ...terminalView.dispositions,
      "agent.roles.request": agentRoles.disposition,
      ...createTrackedWorkDispositions(trackedWork.access, {
        mergeCheck, knownRepository: (key, id) => knownMergeRepository(repositories, liftedStops, key, id),
        openPullRequests: (repository) => openPullsLoop?.answers(repository),
        starts,
        stateEnvironment: options.stateEnvironment ?? process.env,
        directedCrews: () => asks.readDirectedCrews(),
        paidAgents: () => consumer.getRoster().flatMap(({ nodeId, message: { name, paidKey, paidRecord } }) =>
          paidKey === undefined && paidRecord === undefined ? []
            : [{ machine: machineNameFor(nodeId) ?? nodeId, agent: name, ...(paidKey === undefined ? { paidRecord: paidRecord! } : { paidKey }) }]),
        machines: () => directorMachines(consumer.readFeedStatuses(), machineUpdates.current?.latest(), nodeId => machineReports.read(nodeId)?.build, readDisks(),
          { nodeId: hostNodeId, webAddress: publicPageOrigin !== undefined }),
        diagnostics, fleet: readLanes,
        board: { sessions: sessionTickets, fleet: readLanes }, stalled: stalledReader(boardReaders, trackedWork.access, Date.now(), diagnostics),
        asks: () => { const database = asks.openDatabase(); return database === undefined ? undefined : openTicketAsks(database); },
        freeLanes: () => reservations?.freeLanes(admissionGate.availability() !== "available" ? undefined : {
          admitted: machineRegistry.snapshot.admitted.map((member) => member.nodeId), connected: new Set(uplink?.controlNodeIds() ?? []),
        }) ?? { kind: "unknown" },
        onKeelSource: recordKeelSource,
        onOrchestratorNamed: createBoardOrchestratorRoleHandler({
          identities: senderIdentity,
          published: agentRoles.published,
          onRoleChanged: notifyRoleChanged,
          diagnostics,
        }),
        directorWait: () => senderIdentity.directorWait(),
        checkDirector: (context, paneId) => checkNamedDirector(context, paneId, { feed: consumer, identities: senderIdentity, asks }),
      }),
    },
    acceptingUsage: () => acceptingUsage,
    readUsageSnapshot,
    readBalancerMachines: () => balancerMachines({ config, recordedMachine: gatewayRecordMachine(gatewayRecord.current()), nameFor: machineNameFor }),
    readGeminiUsage,
    readMuseUsage,
    readFleetHealth: createFleetHealthReader({
      hostNodeId,
      corpusNodeId: config.corpus.canonicalNodeId,
      corpusReader: corpusReading.corpusReaderPort,
      feed: consumer,
      members: () => machineRegistry.admittedGenerations().keys(),
      feedTtlMs: config.feed.heartbeatSilenceMilliseconds,
      gateway: fleetModelGateway.modelGatewayFor,
      gatewayEvidence: (nodeId, gateway) => uplink?.gatewayHealthFor(nodeId, admittedGeneration(nodeId), gateway),
      hasNoAccount,
    }),
    readGatewayKeyFailures: () => gatewayKeys?.failures(),
    readDisks,
    readReviewCredentials: () => fleetReviewCredentials(
      new Set([hostNodeId, ...machineRegistry.admittedGenerations().keys()]),
      nodeId => uplink?.reviewCredentialsFor(nodeId, admittedGeneration(nodeId)),
    ),
    readLaneCredentials: () => fleetLaneCredentials(
      new Set([hostNodeId, ...machineRegistry.admittedGenerations().keys()]),
      nodeId => uplink?.laneCredentialsFor(nodeId, admittedGeneration(nodeId)),
    ),
    pendingJoins,
    hostUpdate: hostUpdateNotice,
    paneRefusal: (message, context) => paneProtection.requestRefusal(message, context),
    nodeIdDefault: config.daemon.nodeId,
    diagnostics,
    monotonicNow: options.fenceReadinessClock,
    onConnectionOpen: (context) => controller.openConnection(context),
    onConnectionClose: (context) => {
      asks.disconnect(context);
      railGroups.disconnect(context);
      terminalOperator.disconnect(context);
      updates.disconnect(context);
      agentRoles.disconnect(context);
      controller.closeConnection(context);
    },
  });
  const agentProfile = profile.routes;
  laneRoute.serve = (lane) => {
    const laneCredentialCurrent = () => acceptingUsage && admittedGeneration(lane.nodeId) === lane.credentialGeneration;
    if (lane.socket.protocol === LANE_PROFILE_SUBPROTOCOL) {
      if (agentProfile === undefined) lane.socket.close(1011, "Profile host unavailable");
      else agentProfile.serveLane(lane, laneCredentialCurrent);
      return;
    }
    const credential = machineRegistry.snapshot.admitted.find(member =>
      member.nodeId === lane.nodeId && member.credentialGeneration === lane.credentialGeneration);
    serveBrowserSocket(lane.socket, {
      helloTimeoutMilliseconds: config.sidecar.helloTimeoutMilliseconds,
      nodeId: config.daemon.nodeId,
      // A presented resume token cannot adopt another session's leases.
      resolveIdentity: () => controller.resolveIdentity(undefined),
      onConnection: (connection) => router.onConnection(connection),
      inputOrigin: "automation",
      laneNodeId: lane.nodeId,
      laneCredentialCurrent,
      laneAskOwner: askOwner(credential),
      revoked: lane.revoked,
    });
  };

  const sampleHostLoad = machineLoadSampler();
  const hostLoad = () => ({ sessionId: sidecarIncarnation, sample: sampleHostLoad(), receivedAt: performance.now() });
  let lastHostLoad = hostLoad();
  const actionsActivity = new GitHubActionsActivity(config.sidecar.githubActions, undefined, undefined,
    (repository, at) => repositories?.record(repository, at));
  const readOccupancy = (maxLoadAgeMs = loadFreshness): FleetOccupancyReport => {
    const occupancy = readFleetOccupancy(
      consumer.occupancyInventory(),
      [[hostNodeId, lastHostLoad], ...(uplink?.machineLoads() ?? []).filter(([nodeId]) => nodeId !== hostNodeId)],
      performance.now(), config.feed.heartbeatSilenceMilliseconds,
      Number.isFinite(maxLoadAgeMs) && maxLoadAgeMs >= 0 ? Math.min(maxLoadAgeMs, loadFreshness) : 0,
    );
    const actions = actionsActivity.read(Object.keys(occupancy.nodes));
    return {
      ...occupancy,
      disks: readDisks(),
      nodes: Object.fromEntries(Object.entries(occupancy.nodes).map(([nodeId, reading]) => [
        nodeId, {
          ...reading,
          githubActions: actions.nodes[nodeId]!,
          reviewCapacity: reportReviewCapacity(uplink?.reviewCapacityFor(nodeId)),
        },
      ])),
      githubActions: actions.fleet,
    };
  };

  const githubAccess = createGitHubAccessRoutes(config, githubVault, uplink, admittedGeneration);
  let sidecar: SidecarHandle;
  let appStore: ReturnType<typeof openAppSurfaceStore> | undefined;
  const loadStore = () => appStore ??= openAppSurfaceStore(statePath).then(store => {
    try {
      store.syncProtectedPrefixes(config.corpus.protectedPrefixes ?? [], new Date().toISOString());
      return store;
    } catch (error) {
      store.close(); throw error;
    }
  }).catch((error: unknown) => {
    appStore = undefined;
    throw error;
  });
  let appAgent: Promise<ReturnType<typeof createAppAgentRelay>> | undefined;
  async function openAppAgentRelay() {
    if (uplink === undefined || shuttingDown) return undefined;
    return appAgent ??= loadStore()
      .then(store => createAppAgentRelay(store, uplink, config.corpus.canonicalNodeId, config.input.deliveryTimeoutMilliseconds, diagnostics))
      .catch(error => { appAgent = undefined; throw error; });
  }
  const replayAppPurges = (nodeId?: string) => {
    if (uplink === undefined || (appStore === undefined && !existsSync(statePath + APP_SURFACE_SQLITE_SUFFIX))) return;
    void openAppAgentRelay().then(relay => relay?.purgePending(nodeId)).catch(diagnostics);
  };
  const stopAppPurgeReplay = machineAuthority.onFenceAcknowledged(replayAppPurges);
  const sweepAppEvents = async (startup = false) => {
    if (shuttingDown) return;
    const store = await (uplink !== undefined && startup && appStore === undefined && existsSync(statePath + APP_SURFACE_SQLITE_SUFFIX) ? loadStore() : appStore);
    if (store === undefined || shuttingDown) return;
    const now = new Date();
    store.sweepExpiredEvents(now);
    if (uplink !== undefined && store.sweepIdleImageConversations(now) > 0) (await openAppAgentRelay())?.fence();
  };
  const sweepAndReplayAppPurges = (startup = false) => sweepAppEvents(startup).catch(diagnostics).then(() => replayAppPurges());
  const closeAppStore = () => appStore?.then(store => store.close(), (error: unknown) => diagnostics(error instanceof Error ? error.name : typeof error));
  try {
    sidecar = await startSidecar(config.sidecar, {
      appSurface: mountAppSurface({
        photoUploads: true,
        loadStore, canonicalNodeId: config.corpus.canonicalNodeId, report: diagnostics,
        readCorpusSection: uplink?.readCorpusSection.bind(uplink),
        ...(uplink === undefined ? {} : { conversations: { openRelay: openAppAgentRelay, workerNodeId: hostNodeId,
          checkWorker: nodeId => { uplink.appAgentRoute(nodeId, "app-agent.turn.start", config.input.deliveryTimeoutMilliseconds); },
          stopping: holdStopping.signal } }),
      }),
      localSignIns: {
        path: join(cairnStateDirectory, LOCAL_SIGN_IN_FILE_NAME),
        personCheckPath: join(cairnStateDirectory, PERSON_CHECK_FILE_NAME), onDiagnostic: diagnostics,
      },
      personWebOrigin: publicPageOrigin,
      sessionCommandsHosted: true,
      compactHosted: true,
      ...(agentProfile === undefined ? {} : { agentProfile }),
      hostMove: createHostMoveRoute({ hostMode: hostInstallMode(config), origin: pageOrigin, environment: options.stateEnvironment ?? process.env, onDiagnostic: diagnostics }),
      liftedStops: createLiftedStopsRoute({
        origin: publicPageOrigin, store: liftedStops, starts, reasons: () => trackedWork.access?.startReasons,
        readPull: () => readPullForStops, waitingPulls: waitingPullRequests,
        onMergeLiftChanged: ({ repository, number }) => {
          readinessOpenPulls.invalidate(repository, number);
          return readPullForStops?.(repository, number);
        },
        mergeSwitchTarget: mergeSwitchLookup(github, lookupsStopping.signal),
        onDiagnostic: diagnostics,
      }),
      workflowChanges: composeWorkflowChanges({
        origin: workflowPublicOrigin(config.sidecar, publicPageOrigin),
        changes: workflowChanges, lookUp: createWorkflowChangeLookUp(githubLookups), diagnostics,
        asks, machine: config.daemon.nodeId, stateDirectory: cairnStateDirectory, githubAccess,
      }),
      githubAccess,
      githubApps: createGitHubAppRoutes(config, cairnStateDirectory, diagnostics),
      linearConnections: new LinearConnectionRoutes({ config: config.sidecar, vault: linearVault, control: trackedWork.linear, quota: linearQuota, webhookHostname: config.tunnel.webhookHostname, diagnostics }),
      laneTemplatesPath: options.laneTemplatesPath,
      laneModelSettings,
      reviewModelSettings,
      providerAccounts: {
        dispatch: providerAccountsDispatch,
        onDiagnostic: diagnostics,
      },
      providerEndpoints: {
        dispatch: providerEndpoints,
        onDiagnostic: diagnostics,
      },
      providerKeys: {
        dispatch: providerKeys,
        onDiagnostic: diagnostics,
      },
      railGroupsHosted: configuredUplink !== undefined,
      transportDropsHosted: configuredUplink !== undefined,
      nodeId: config.daemon.nodeId,
      authenticateSetupHost: setupHostAuthenticator(hostNodeId, admissionGate, machineRegistry),
      readFleetOccupancy: readOccupancy,
      readLaneCounts: () => countLiveLanes(consumer.laneCountInventory()),
      readRecentLanes: () => (
        reservations === undefined ? { lanes: [] }
          : readRecentLaneHistory([...reservations.closedLaneCandidates(), ...seenAgents?.candidates() ?? []], consumer)
      ),
      readTeamKeys: trackedWork.teamKeys,
      readRepositories: async () => await repositoryMaps?.list() ?? { kind: "unavailable" },
      readRepositoryMap: async repository => await repositoryMaps?.open(repository) ?? { kind: "unavailable" },
      saveRepositoryLayout: async (repository, layout) => await repositoryMaps?.setLayout(repository, layout) ?? "unavailable",
      onboardingStarts,
      linearTickets: { lookUp: trackedWork.lookUpTicket, diagnostics },
      sentImages: { read: hostedImageReader(asks, sentImages), diagnostics },
      githubPullRequests: { lookUp: lookUpPullRequest, diagnostics },
      githubCommits: { lookUp: lookUpCommit, diagnostics },
      onConnection: (connection) => router.onConnection(connection),
      resolveIdentity: (presentedResumeToken) => controller.resolveIdentity(presentedResumeToken),
      ...(options.accessKeySet === undefined ? {} : { accessKeySet: options.accessKeySet }),
      build: options.releaseBuild,
      afterOpen: defer, readUpdateHold: () => hold === undefined ? undefined : "unreadableReason" in hold ? hold : {},
      readReady: () => laneRoute.serve !== undefined && !shuttingDown,
    });
  } catch (error: unknown) {
    stopAppPurgeReplay();
    await closeAppStore();
    agentMessages?.close();
    inbox.close();
    workflowChanges.close();
    pullRequestAgents.close();
    rulings.close();
    askRuns.close();
    updates.close();
    await transportReports.close();
    stopDirectorRoleGuide();
    senderIdentity.close();
    terminalRecord.close();
    // A map read under way needs the names in Tracked work's store.
    openPullsLoop?.stop();
    await repositoryMaps?.stop();
    await trackedWork.stop();
    asks.close();
    await uplink?.close();
    router.close();
    controller.close();
    removeDaemonAvailabilitySubscription();
    paneSizing.removeSubscriptions();
    pinnedSizes.close();
    removeAuthorityCapabilitySubscription?.();
    removeAuthorityLeaseSubscription?.();
    transcripts.removeSubscription();
    fleetDefaultsSource?.close();
    hostUpdateNotice.close();
    consumer.close();
    turnCheckpoint.close();
    starts.close();
    readinessOpenPulls.close();
    liftedStops.close();
    sessionTickets.close();
    throw error;
  }

  // Only once the start has succeeded, since a refused start closes no store. In the background, so a slow access list on
  // Windows does not delay the host.
  void afterOpen(() => { void sentImages?.open(); });
  const recoverLaunches = composeLaunchRecovery(reservations, consumer, machineRegistry, launchGeneration, checkStartPane, () => acceptingUsage);
  const recoverLaneReservations = () => { void recoverReservations().then(recoverLaunches).catch(diagnostics); };
  // The port is this process's now, so no other host is still running a press it is about to end.
  void afterOpen(() => { compactPresses.settleAfterRestart();
    reservations?.refreshRecoveryOnInventory(recoverLaneReservations);
    recoverLaneReservations(); });
  const gatewayRecordWatch = startAfterOpen(() => gatewayRecord.watch(loadInterval, () => {
    const view = gatewayRecord.current();
    if (view.kind === "readable" && view.open === undefined) uplink?.broadcastModelGateway();
  }));
  const loadTimer = startAfterOpen(() => setInterval(() => {
    void sweepAndReplayAppPurges();
    recoverLaneReservations();
    updates.checkMove();
    lastHostLoad = hostLoad();
    sessionTickets.record(readLanes(), Date.now());
    starts.drain();
  }, loadInterval).unref());
  void afterOpen(() => { void sweepAndReplayAppPurges(true); });
  const stopActionsPoll = startAfterOpen(() => actionsActivity.start());
  void afterOpen(() => {
    provenBuilds?.start();
    openPullsLoop?.start();
    agentConfigPoll.head = startAgentConfigHeadPoll({ source: agentConfigHeadSource(uplink, github), stopping: lookupsStopping.signal,
      onPoll: () => harnessStatus.inputsChanged(), diagnostics }).head;
  });
  const reviewLine = startAfterOpen(() => dailyReviewLineFor(readReviewHistory, {
    statePath: `${statePath}.review-line.json`,
    director: () => directorNoticeTarget(consumer, readDesignatedDirector()),
    reports: reportPrompts, diagnostics,
  }));
  defer(() => { wake.current = directorInboxWake({
    inbox, asks, feed: consumer,
    predecessors: successors.predecessors,
    ...(configuredUplink === undefined ? {} : { orchestrators: {
      inbox: inbox.hostInbox,
      recipients: (roster) => orchestratorWakeRecipients(messageRouting, senderIdentity, roster),
      onChange: listener => inbox.onHostInboxChange(listener),
      requireIdleComposerFor: nodeId => uplink?.requireIdleComposerFor(nodeId) === true,
    } }),
    director: (roster) => directorNoticeTarget(consumer, readDesignatedDirector(), roster),
    authority: machineAuthority, leases, input: inputHandler,
    isConnected: nodeId => uplink?.hasControlLeg(nodeId) === true,
    holdsOperatorView: ownerId => controller.ownsBrowserView(ownerId),
    sendLimitMs: config.input.deliveryTimeoutMilliseconds,
    timer: options.fenceReadinessTimer, diagnostics,
  }); });
  defer(() => { retries.current = apiErrorRetries({
    enabled: config.sidecar.continueAfterApiError === true,
    path: `${statePath}.api-error-retries.json`,
    feed: consumer, authority: machineAuthority, leases, input: inputHandler,
    isConnected: nodeId => uplink?.hasControlLeg(nodeId) === true,
    restRetried: (node, occurrence) => agentRests?.act(node, occurrence, "retried-api-error"),
    holdsOperatorView: ownerId => controller.ownsBrowserView(ownerId),
    log: line => diagnostics(line),
    notices: {
      reports: reportPrompts, asks, machineName: machineNameFor,
      inbox: { accepts: target => typeof noticesInbox.destination(target) === "object", withdraw: id => inbox.hostInbox.withdrawHostNotice(id).kind === "withdrawn" },
      parentOf: row => apiErrorNoticeParent(consumer, row, readDesignatedDirector, crewNotice),
    },
  });
    consumer.setApiErrorRetry(retries.current.view);
    consumer.restateApiErrorRetry();
    removedBeforeRetries.forEach(retries.current.removeMachine);
    removedBeforeRetries.clear();
  });
  defer(() => {
    try {
      verificationPacketsStore = new VerificationPacketsStore(statePath);
    } catch (error) {
      diagnostics(new Error("Verification packet store unavailable", { cause: error }));
    }
  });
  const stopResetNews = startAfterOpen(() => startResetNews(resetNews, options.resetNewsIO?.schedule));
  const opened = hold === undefined ? Promise.resolve() : pollUpdateHoldOpen(hold, holdStopping.signal, undefined, diagnostics).then(async () => {
    for (const start of deferred) { if (holdStopping.signal.aborted) return; await start(); }
    if (!shuttingDown) { hold = undefined; admissionGate.heldNode = undefined;
      updates.keepAdmitted();
      if (fleetStateReadable) admissionGate.openAfterReconciliation();
      uplink?.reconnectAfterUpdate(hostNodeId);
    }
  }, error => { if (!holdStopping.signal.aborted) throw error; });
  void opened.catch(diagnostics);
  let closePromise: Promise<void> | undefined;
  return {
    address: sidecar.address,
    appAddress: sidecar.appAddress,
    openAppAgentRelay,
    connectorUplink: uplink,
    bulkMoves,
    pendingJoins,
    opened, updateHeld,
    reloadFleet: (next, digest) => updateHeld()
      ? Promise.resolve({ kind: "refused", cause: "unavailable", reason: "The host is still starting" }) : reloadFleet(next, digest),
    invalidateLaneAdmissionConfig,
    readFleetOccupancy: readOccupancy,
    readUsageSnapshot,
    verificationPackets,
    close(): Promise<void> {
      closePromise ??= (async () => {
        // Readiness drops first, so a deploy check sees 503 for the whole drain.
        shuttingDown = true;
        holdStopping.abort(); await opened.catch(diagnostics);
        gatewayRecordWatch()?.close();
        // A lookup may outlast shutdown, so its waiters are released before the server closes.
        trackedWork.stopLookups();
        const decisionReadingsStopped = Promise.all([decisionCompliance.stop(), drainWithin(pullCompliance.stop(), options.drainTimer)]);
        openPullsLoop?.stop();
        lookupsStopping.abort();
        laneAutoClose?.close();
        stopUpdateStatus();
        stopUpdateRoster();
        const drained = await drainWithin(drainRouterThenReports(router, reportPrompts), options.drainTimer);
        if (drained === "timed-out") diagnostics(`shutdown drain passed ${String(SIDECAR_DRAIN_MS)} ms with work still running`);
        // Before acceptingUsage drops and the uplink closes, or the drain logs a revoked sender instead of the shutdown.
        // The checkpoint freezes first, so a list arriving after the notices close cannot consume a finish that will not be delivered.
        consumer.freezeTurnCheckpoint();
        agentRests?.close();
        stopReviewStamps()?.();
        laneFinishedNotices()?.close();
        reviewLine()?.close();
        wake.current?.close();
        stopResetNews()?.();
        retries.current?.close();
        compactPresses.close();
        agentMessages?.close();
        startupAsks.current?.close();
        reportPrompts.close();
        // After the queues close, so a report cut off here is logged as a shutdown rather than a sender leaving.
        router.closeConnections();
        acceptingUsage = false;
        inbox.close();
        workflowChanges.close();
        pullRequestAgents.close();
        rulings.close();
        askRuns.close();
        updates.close();
        await transportReports.close();
        stopDirectorRoleGuide();
        await decisionReadingsStopped;
        asks.close();
        senderIdentity.close();
        terminalRecord.close();
        clearInterval(loadTimer());
        await provenBuilds?.stop();
        stopActionsPoll()?.();
        await sidecar.close().finally(async () => {
          // A map read under way needs the names in Tracked work's store.
          await repositoryMaps?.stop();
          await trackedWork.stop();
          gatewayKeys?.stop();
          removeGatewayKeyReadiness()?.();
          const startsStopped = onboardingStarts?.stop();
          stopAppPurgeReplay();
          await uplink?.close();
          await appAgent?.catch(diagnostics); await closeAppStore();
          // Before the start store closes, or a start cut off here could not record how far it came.
          await startsStopped;
          router.close();
          controller.close();
          removeDaemonAvailabilitySubscription();
          paneSizing.removeSubscriptions();
          removeAuthorityCapabilitySubscription?.();
          removeAuthorityLeaseSubscription?.();
          transcripts.removeSubscription();
          fleetDefaultsSource?.close();
          hostUpdateNotice.close();
          consumer.close();
          turnCheckpoint.close();
          starts.close();
          readinessOpenPulls.close();
          verificationPacketsStore?.close();
          liftedStops.close();
          sessionTickets.close();
          pinnedSizes.close();
          await sentImages?.close();
          stopEventLoopWatcher();
          // Last, so the lock outlives every other shutdown step: a second sidecar starting the
          // instant this one released would otherwise meet a half-closed uplink.
          await closeRevocationStore();
        });
      })();
      return closePromise;
    },
  };
}

function hostedImageReader(asks: ReturnType<typeof operatorAskDisposition>, sent: SentImageStore | undefined) {
  return async (id: string) => ASK_IMAGE_ID.test(id) ? asks.readImage(id) : await sent?.read(id);
}

function composeModelSettings(templatesPath: string | undefined,
  config: { connector?: Pick<NonNullable<CairnConfigInput["connector"]>, "reviewGateway" | "yoAdapter"> | undefined },
  uplink: ConnectorUplinkServer | undefined, diagnostics: (error: unknown) => void) {
  if (templatesPath === undefined) return {};
  const settingsDirectory = dirname(templatesPath);
  const offers = () => [...(uplink?.controlNodeIds() ?? [])].flatMap(nodeId => {
    const report = uplink?.launchModelsFor(nodeId);
    return report === undefined ? [] : [report];
  });
  const adapter = config.connector?.reviewGateway ?? config.connector?.yoAdapter;
  return {
    laneModelSettings: createLaneModelSettings(join(settingsDirectory, LANE_MODEL_SETTINGS_FILE_NAME), offers, diagnostics),
    reviewModelSettings: createReviewModelSettings(join(settingsDirectory, REVIEW_MODEL_SETTINGS_FILE_NAME), offers, async () =>
      adapter === undefined ? undefined : await readReviewGatewayModels(adapter.role === "provider" ? adapter.adapterPort : adapter.listenPort),
    diagnostics),
  };
}

function composedSentImages(
  statePath: string, index: SenderIdentityStore, takesPrompts: boolean, diagnostics: (message: unknown) => void,
): SentImageStore | undefined {
  return takesPrompts ? new SentImageStore({
    directory: `${statePath}.sent-images`,
    index,
    onDiagnostic: (message, error) => diagnostics(`${message}: ${error instanceof Error ? error.message : String(error)}`),
  }) : undefined;
}

/**
 * The chat view's transcript route. A session is listed when the published roster names it on
 * that machine; a departure the feed publishes keeps the pane's last session readable for the grace.
 */
function composedTranscriptReader(options: Readonly<{
  config: CairnConfig;
  consumer: FeedConsumer;
  uplink: ConnectorUplinkServer | undefined;
  machineAuthority: MachineAuthorityRegistry;
  senderIdentity: SenderIdentityStore;
  hidesPane: (nodeId: string, paneId: string, agentId: string) => boolean;
}>): Readonly<{ reader: SessionTranscriptReader; removeSubscription: () => void }> {
  const { config, consumer, uplink } = options;
  const reader = new SessionTranscriptReader({
    authority: options.machineAuthority,
    capabilitiesFor: (nodeId) => uplink?.actionCapabilitiesFor(nodeId) ?? [],
    isConnectedFor: (nodeId) => uplink?.hasControlLeg(nodeId) === true,
    listsSession: (nodeId, sessionId) =>
      consumer.getRoster().some((entry) => entry.nodeId === nodeId && entry.message.sessionId === sessionId),
    departedSessionGraceMs: config.sidecar.transcript.departedSessionGraceMilliseconds,
    callDeadlineMs: config.input.recentReadDeadlineMilliseconds,
    awaitSenders: (nodeId, sessionId, items) => options.senderIdentity.awaitCommandSenders(nodeId, sessionId, items),
    annotateItems: (nodeId, sessionId, items, direction, operator) =>
      options.senderIdentity.annotateTranscriptItems(nodeId, sessionId, items, direction, operator),
  });
  const removeSubscription = consumer.subscribe((observation) => {
    const message = observation.message;
    if (message.type === "agent.gone" && message.sessionId !== null) {
      reader.noteDeparture(observation.nodeId, message.paneId, message.sessionId, options.hidesPane(observation.nodeId, message.paneId, message.agentId));
    }
  });
  return { reader, removeSubscription };
}

// No corpus configured: no reader is built, so no corpus folder is ever opened (CAI-2060).
function composedCorpusReading(
  config: CairnConfig,
  diagnostics: (message: unknown) => void,
): Readonly<{ corpusReaderPort?: CorpusReaderPort; noCorpusConfigured: boolean }> {
  if (config.corpus.canonicalNodeId === undefined) {
    return { noCorpusConfigured: true };
  }
  const corpusReaderPort = createConfiguredCorpusReader({
    nodeId: config.daemon.nodeId,
    authoringFolder: authoringFolderFor(config),
    diagnostics,
  });
  return { corpusReaderPort, noCorpusConfigured: false };
}

/** The pane size reconciler, the resize handler in front of it, and the events that wake it. */
function composedPaneSizing(options: Readonly<{
  machineAuthority: MachineAuthorityRegistry;
  leases: LeaseRegistry;
  consumer: FeedConsumer;
  uplink: ConnectorUplinkServer | undefined;
  callDeadlineMs: number;
  onDiagnostic: NonNullable<PaneSizeReconcilerOptions["onDiagnostic"]>;
  onResizeStarted: NonNullable<PaneSizeReconcilerOptions["onResizeStarted"]>;
  pinned: PinnedSizes;
  afterOpen: (start: () => void) => void;
}>): Readonly<{ resizeHandler: PaneResizeHandler; forgetPane: PaneSizeReconciler["forgetPane"]; sizeChanged: PaneSizeReconciler["sizeChanged"]; removeSubscriptions: () => void }> {
  const { machineAuthority, leases, consumer } = options;
  const offeredCapabilitiesFor = (nodeId: string): readonly string[] =>
    options.uplink?.offeredCapabilitiesFor(nodeId) ?? [];
  const reconciler = new PaneSizeReconciler({
    authority: machineAuthority,
    leases,
    feed: consumer,
    offeredCapabilitiesFor,
    callDeadlineMs: options.callDeadlineMs,
    onDiagnostic: options.onDiagnostic,
    onResizeStarted: options.onResizeStarted,
    sizeFor: (nodeId, paneId, asked) => options.pinned.sizeFor(nodeId, paneId, asked),
  });
  let removers: (() => void)[] = [];
  options.afterOpen(() => { removers = [
    // Ahead of the reconciler, so a reading is known to the setting before a size is decided from it.
    consumer.subscribe((message) => options.pinned.observeFeed(message)),
    consumer.subscribe((message) => reconciler.observeFeed(message)),
    leases.onLeaseEvent((event) => {
      if (event.kind === "transferred") {
        reconciler.leaseChanged(event.fromKey);
        reconciler.leaseChanged(event.toKey);
      } else reconciler.leaseChanged(event.key);
    }),
    machineAuthority.onFenceAcknowledged((nodeId) => { reconciler.readinessChanged(nodeId); options.pinned.retry(nodeId); }),
    machineAuthority.onControlAdmitted((nodeId) => { reconciler.readinessChanged(nodeId); options.pinned.retry(nodeId); }),
  ]; });
  return {
    resizeHandler: new PaneResizeHandler({ leases, feed: consumer, offeredCapabilitiesFor, reconciler }),
    sizeChanged: (nodeId, paneId) => reconciler.sizeChanged(nodeId, paneId),
    forgetPane: (nodeId, paneId) => reconciler.forgetPane(nodeId, paneId),
    removeSubscriptions: () => {
      for (const remove of removers) {
        remove();
      }
    },
  };
}

function composedCorpusApproval(config: CairnConfig, hostNodeId: string, sidecarIncarnation: string,
  uplink: ConnectorUplinkServer | undefined, environment: NodeJS.ProcessEnv, diagnostics: (error: unknown) => void) {
  const hostWritesApproval = config.sidecar.access === undefined && config.corpus.canonicalNodeId === hostNodeId;
  const corpusApprovalEpochFor = (nodeId: string) => {
    if (nodeId !== config.corpus.canonicalNodeId) return undefined;
    if (config.sidecar.access === undefined) return hostWritesApproval ? sidecarIncarnation : undefined;
    return uplink?.corpusApprovalEpochFor(nodeId);
  };
  const localApproval = hostWritesApproval ? {
    requirePerson: config.sidecar.hostMode === "local",
    writer: createCorpusApprovalWriter({
      environment,
      logPrefix: "[cairn-sidecar]",
      stillAllowed(current) {
        if (current.sidecar.access !== undefined || current.corpus.canonicalNodeId !== hostNodeId) {
          throw new Error("Host is no longer the canonical approval writer");
        }
      },
    }),
    onDiagnostic: diagnostics,
  } : undefined;
  return { corpusApprovalEpochFor, localApproval };
}

/** Both corpus routes exist only when the config names a canonical machine; otherwise the router answers no-corpus. */
function composedCorpusHandlers(options: Readonly<{
  config: CairnConfig;
  corpusApprovalEpochFor: (nodeId: string) => string | undefined;
  localApproval: LocalCorpusApproval | undefined;
  diagnostics: (error: unknown) => void;
  uplink: ConnectorUplinkServer | undefined;
  machineAuthority: MachineAuthorityRegistry;
  timer?: FenceReadinessTimer | undefined;
  clock?: MonotonicClock | undefined;
}>): Readonly<{ corpusInboxHandler?: CorpusInboxHandler; corpusApprovalHandler?: CorpusApprovalHandler }> {
  const canonicalNodeId = options.config.corpus.canonicalNodeId;
  if (canonicalNodeId === undefined) {
    return {};
  }
  const routing = {
    authority: options.machineAuthority,
    canonicalNodeId,
    capabilitiesFor: (nodeId: string) => options.uplink?.actionCapabilitiesFor(nodeId),
    isConnectedFor: (nodeId: string) => options.uplink?.hasControlLeg(nodeId) ?? false,
    callDeadlineMs: options.config.corpus.writeTimeoutMilliseconds,
    timer: options.timer,
    clock: options.clock,
  };
  options.uplink?.useCorpusRelay(new CorpusWriteHandler({
    ...routing,
    supportsKnowledgeRecord: (nodeId) => options.uplink?.supportsKnowledgeRecord(nodeId) === true,
    supportsKnowledgeNameTopic: (nodeId) => options.uplink?.supportsKnowledgeNameTopic(nodeId) === true,
    supportsKnowledgeQuiz: (nodeId) => options.uplink?.supportsKnowledgeQuiz(nodeId) === true,
  }));
  options.uplink?.useCorpusReadRouter(new CorpusReadRouter({ canonicalNodeId }));
  return {
    corpusInboxHandler: new CorpusInboxHandler(routing),
    corpusApprovalHandler: new CorpusApprovalHandler({
      ...routing, epochFor: options.corpusApprovalEpochFor, local: options.localApproval, onRefusal: options.diagnostics,
    }),
  };
}

export function apiErrorNoticeParent(
  feed: Pick<FeedConsumer, "getRoster" | "absenceProvenFor" | "parentRosterUnread" | "rosterGenerationFor" | "locateSession" | "subscribe">,
  row: Parameters<NonNullable<Parameters<typeof apiErrorRetries>[0]["notices"]>["parentOf"]>[0],
  readDirector: () => DirectorDesignation | null,
  recipients: (subject: CrewNoticeSubject) => ReturnType<typeof crewNoticeTargets>,
): ReturnType<NonNullable<Parameters<typeof apiErrorRetries>[0]["notices"]>["parentOf"]> {
  if (row.role === "lane" && (row.parentLinksUnavailable === true || feed.parentRosterUnread(row.nodeId, row.agentId))) return { kind: "wait" };
  if (row.role !== "orchestrator") return LaneFinishedNotices.parentOf(feed, row);
  const director = readDirector();
  if (director === null) return { kind: "none" };
  const targets = recipients({ node: row.nodeId, agentId: row.agentId });
  if (targets.unread) return { kind: "wait" };
  if (targets.director !== undefined) return { kind: "found", target: targets.director, ...(targets.unknown ? { unknownCrew: true } : {}) };
  if (!targets.unknown && !targets.directed) return { kind: "none" };
  return feed.absenceProvenFor(director.ref.node) ? { kind: "none" } : { kind: "wait" };
}

function composedInputPort(options: Readonly<{
  config: CairnConfig;
  uplink: ConnectorUplinkServer | undefined;
  machineAuthority: MachineAuthorityRegistry;
  onWrite: (write: InputAdmissionValidator, keys: readonly string[] | undefined, at: number) => void;
}>): DaemonInputPort {
  return createRemoteInputPort({
    onWrite: options.onWrite,
    authority: options.machineAuthority,
    capabilitiesFor: (nodeId) => options.uplink?.actionCapabilitiesFor(nodeId),
    promptAttachmentsFor: (nodeId) => options.uplink?.promptAttachmentsFor(nodeId) === true,
    guardedStopFor: (nodeId) => options.uplink?.guardedStopFor(nodeId) === true,
    clearLineFor: (nodeId) => options.uplink?.clearLineFor(nodeId) === true,
    strictInputLineFor: (nodeId) => options.uplink?.strictInputLineFor(nodeId) === true,
    requireIdleComposerFor: (nodeId) => options.uplink?.requireIdleComposerFor(nodeId) === true,
    sessionCommandsFor: (nodeId) => options.uplink?.sessionCommandsFor(nodeId) === true,
    isConnectedFor: (nodeId) => options.uplink?.hasControlLeg(nodeId) ?? false,
    transitAllowanceFor: (nodeId) => options.uplink?.actionDispatcher.transitAllowanceFor(nodeId),
    callDeadlineMs: options.config.input.daemonCallDeadlineMilliseconds,
  });
}

/** A switch these end still happened. */
const SWITCHED_NOTICES: ReadonlySet<string> = new Set([MODEL_SWITCH_NOTICES["default-changed"], MODEL_SWITCH_NOTICES["default-unchecked"]]);

/** Tells the host's own readings about an effort key or a model switch that reached one of its panes. */
export function hearingEffortKeys(
  localNodeId: string,
  local: Readonly<{ effortKeySent: (paneId: string) => void; modelSwitched: (paneId: string, sessionId: string, at: number) => void }>,
  port: DaemonInputPort,
): DaemonInputPort {
  const send = port.sendKeys.bind(port);
  const sendKeys: DaemonInputPort["sendKeys"] = async (nodeId, paneId, keys, admission) => {
    const note = await send(nodeId, paneId, keys, admission);
    if (nodeId === localNodeId && keys.some(key => key === "shift+up" || key === "shift+down")) local.effortKeySent(paneId);
    return note;
  };
  const prompt = port.submitPrompt.bind(port);
  const submitPrompt: DaemonInputPort["submitPrompt"] = async (...call) => {
    const [nodeId, paneId, text] = call;
    const sessionId = nodeId === localNodeId && modelSwitchTarget(text) !== undefined ? call[6]?.requireIdleEmpty?.claudeSessionId : undefined;
    const calledAt = Date.now();
    const heard = (): void => { if (sessionId !== undefined) local.modelSwitched(call[3].expectedTerminalId ?? paneId, sessionId, calledAt); };
    try {
      const sent = await prompt(...call);
      heard();
      return sent;
    } catch (error: unknown) {
      if (error instanceof Error && SWITCHED_NOTICES.has(error.message)) heard();
      throw error;
    }
  };
  // Replaced on the port itself: a copy would lose the methods its class holds.
  return Object.assign(port, { sendKeys, submitPrompt });
}

function composedInputObserver(options: Readonly<{
  config: CairnConfig;
  daemonClient: HerdrDaemonClient;
  uplink: ConnectorUplinkServer | undefined;
  machineAuthority: MachineAuthorityRegistry;
}>): PaneObserver {
  const localObserver = new HerdrPaneObserver(options.daemonClient);
  if (options.uplink === undefined) {
    return localObserver;
  }
  return createNodeRoutedPaneObserver({
    localNodeId: options.config.daemon.nodeId,
    local: localObserver,
    remote: new RemotePaneObserver({
      dispatcher: remotePaneReadDispatcher(
        options.machineAuthority,
        options.config.input.deliveryTimeoutMilliseconds,
      ),
      hasCapability: (nodeId) =>
        options.uplink?.actionCapabilitiesFor(nodeId).includes("pane.read") === true,
      isConnected: (nodeId) => options.uplink?.hasControlLeg(nodeId) === true,
    }),
  });
}

function remotePaneReadDispatcher(
  authority: MachineAuthorityRegistry,
  callDeadlineMs: number,
): RemotePaneReadDispatcher {
  return {
    dispatchRead: async (nodeId, payload) => {
      const outcome = authority.dispatch(
        nodeId,
        {
          sessionKey: { nodeId, sessionId: "pane.read" },
          ownerId: "pane.read",
          epoch: 0,
        },
        "pane.read",
        payload,
        { deadline: Deadline.after(callDeadlineMs, monotonicNowMs), mutation: false },
      );
      if (outcome.kind === "refused") {
        return { outcome: "refused", reason: outcome.reason };
      }
      const settlement = (await outcome.settled).settlement;
      if (settlement.outcome === "ok") {
        return { outcome: "ok", text: settlement.result.text };
      }
      if (settlement.outcome === "unknown") {
        return { outcome: "unknown", cause: settlement.cause };
      }
      return { outcome: settlement.outcome, reason: settlement.reason };
    },
  };
}

function composedFeedGenerationFor(options: Readonly<{
  config: CairnConfig;
  consumer: FeedConsumer;
  uplink: ConnectorUplinkServer | undefined;
}>): (nodeId: string) => number | undefined {
  // Local records follow the daemon feed, whose reconnect count differs from the connector's.
  return (nodeId) => nodeId === options.config.daemon.nodeId
    ? options.consumer.feedGenerationFor(nodeId)
    : options.uplink?.feedGenerationFor(nodeId);
}

function composedKillPort(options: Readonly<{
  config: CairnConfig;
  consumer: FeedConsumer;
  uplink: ConnectorUplinkServer | undefined;
  machineAuthority: MachineAuthorityRegistry;
  timer?: FenceReadinessTimer | undefined;
  clock?: MonotonicClock | undefined;
}>): RemoteKillPort {
  return new RemoteKillPort({
    authority: options.machineAuthority,
    capabilitiesFor: (nodeId) => options.uplink?.actionCapabilitiesFor(nodeId),
    isConnectedFor: (nodeId) => options.uplink?.hasControlLeg(nodeId) ?? false,
    feedGenerationFor: composedFeedGenerationFor(options),
    callDeadlineMs: options.config.kill.daemonCallTimeoutMilliseconds,
    closeCaptureMaxBudgetFor: (nodeId) => options.uplink?.closeCaptureMaxBudgetFor(nodeId),
    timer: options.timer,
    clock: options.clock,
  });
}

function createSpawnDirectoryResolver(options: Readonly<{
  directoryResolver: DirectoryResolverPort;
}>): SpawnDirectoryResolver {
  return {
    resolve: async (nodeId, path, requester) => {
      const response = await options.directoryResolver.resolve({
        type: "directory.resolve",
        requestId: requester.requestId ?? `spawn-resolve-${randomUUID()}`,
        nodeId,
        path,
      });
      if (response.type === "directory.resolved" && "absolutePath" in response) return { absolutePath: response.absolutePath };
      if (response.type === "error" && response.fieldPath === "workingDirectory") return { reason: "invalid", detail: response.message };
      if (response.type === "directory.resolved" && "reason" in response) {
        return { reason: response.reason };
      }
      return { reason: "invalid" };
    },
  };
}

/** The glossary reaches a model only through the connector's Codex ingress, so a host without a connector has no glossary. */
function composedGlossary(
  config: CairnConfig, cairnStateDirectory: string, diagnostics: (message: unknown) => void,
): Pick<FeedLeaseRouterControllerOptions, "glossary"> {
  return config.connector === undefined ? {} : { glossary: createGlossary({
    model: codexGlossaryModel(join(config.connector.paths.stateRoot, "codex-ingress-port")),
    cachePath: join(cairnStateDirectory, "glossary-cache.json"), diagnostics,
  }) };
}

function laneReservationPolicy(
  config: CairnConfig,
  overrideLoadAllowsStart: ReservationPolicy["loadAllowsStart"],
  loadAllowsStart: ReservationPolicy["loadAllowsStart"],
  measuredLimit: (nodeId: string) => number | undefined,
): ReservationPolicy | undefined {
  const mode = config.sidecar.fleet?.laneCapacityMode;
  if (mode === undefined && overrideLoadAllowsStart === undefined) return undefined;
  const ceilings = config.sidecar.fleet?.laneCeilings ?? {};
  const policy = { ceilings, loadAllowsStart: overrideLoadAllowsStart ?? loadAllowsStart };
  return mode === "measured" ? { ...policy, mode, measuredLimit }
    : { ...policy, mode: mode ?? "configured" };
}

/** Undefined on a host without an uplink or without its own start store: neither can start a lane. */
function composeOnboardingStarts(
  maps: RepositoryMaps | undefined, reservations: LaneReservations | undefined, uplink: ConnectorUplinkServer | undefined,
  options: Pick<OnboardingStartsOptions, "relay" | "hostNodeId" | "diagnostics" | "roster">,
): OnboardingStarts | undefined {
  if (maps === undefined || reservations === undefined || uplink === undefined) return undefined;
  const starts = new OnboardingStarts({ ...options, maps, reservations, isConnected: nodeId => uplink.hasControlLeg(nodeId) });
  maps.useOnboardingStarts(starts);
  return starts;
}

/** Undefined for a host that cannot order builds: a checkout, or a release without its own commit count. */
function composeProvenBuilds(options: ComposeSidecarOptions, statePath: string, onChange: () => void,
  diagnostics: (message: string) => void): ProvenBuilds | undefined {
  const { bootstrapUrl, commitCount, buildsRequest } = options;
  if (bootstrapUrl === undefined || commitCount === undefined) return undefined;
  return new ProvenBuilds({ path: resolveProvenBuildsPath(statePath), bootstrapUrl, commitCount, onChange, onDiagnostic: diagnostics, request: buildsRequest });
}

function composeLaneReservations(options: Readonly<{
  config: CairnConfig;
  statePath: string;
  diagnostics: (message: string) => void;
  policy: ReservationPolicy | undefined;
  closeLock(): Promise<void>;
  afterOpen: (start: () => void) => void;
  uplinkConfigured: boolean;
  injectedStore: RevocationStore | undefined;
  fleetStateReadable: boolean;
  /** Reads the repository maps. */
  github: GitHubMergeReader | undefined;
  inventory(): Parameters<typeof readFleetOccupancy>[0];
}>) {
  const { config, policy, statePath, closeLock } = options;
  let reservations: LaneReservations | undefined;
  if (options.uplinkConfigured && options.injectedStore === undefined && options.fleetStateReadable) {
    reservations = LaneReservations.open(`${statePath}.lane-attempts.sqlite`, policy, () =>
      readFleetOccupancy(options.inventory(), [], performance.now(), config.feed.heartbeatSilenceMilliseconds, 0), options.afterOpen);
  } else if (policy !== undefined) throw new Error("Lane admission requires the fleet-state lock");
  // Only the holder of the fleet-state lock may write the store beside it.
  const store = reservations === undefined ? undefined : new ArchitectureStore(resolveArchitectureStorePath(statePath), options.diagnostics);
  const maps = store === undefined ? undefined : new RepositoryMaps({ store, source: mapSourceFor(options.github), diagnostics: options.diagnostics,
    repositoryNames: () => options.github?.names(),
    accessReady: async owner => (await options.github?.accessDecision(owner))?.kind === "allowed" });
  return {
    reservations,
    repositories: store,
    repositoryMaps: maps,
    onStartReply: store === undefined ? undefined : startSightings({
      store, diagnostics: options.diagnostics, startedAt: id => reservations?.startedAt(id),
    }),
    close: async () => {
      await maps?.stop();
      await store?.written();
      try { reservations?.close(); }
      finally { await closeLock(); }
    },
  };
}

/** Without a host connection or a configured data host the review store cannot be read. */
function hostReviewReadFor(uplink: ConnectorUplinkServer | undefined, config: CairnConfig, hostNodeId: string): HostReviewRead | undefined {
  if (uplink === undefined || config.reviewHistory?.dataHostNodeId === undefined) return undefined;
  return (operation, signal) => uplink.readReviewHistory(hostNodeId, operation, signal);
}

/** Without a host connection no machine can be asked. */
function buildTokenSourcesFor(uplink: ConnectorUplinkServer | undefined, authority: MachineAuthorityRegistry, sessions: SessionTicketStore): BuildTokenSources | undefined {
  return uplink === undefined ? undefined : { sessions, ask: sessionTokensAsker({ authority, capabilitiesFor: (nodeId) => uplink.actionCapabilitiesFor(nodeId) }) };
}

function dailyReviewLineFor(read: HostReviewRead | undefined,
  options: Omit<Parameters<typeof dailyReviewLine>[0], "read">): ReturnType<typeof dailyReviewLine> | undefined {
  return read === undefined ? undefined
    : dailyReviewLine({ ...options, read: (date) => read({ name: "review_report", arguments: { date } }) });
}

function composeLaunchRecords(reservations: LaneReservations | undefined, hostNodeId: string, registry: RevocableMachineRegistry,
  admittedGeneration: (nodeId: string) => number | undefined) {
  let ready = false;
  const launchGeneration = (nodeId: string) => ready ? admittedGeneration(nodeId) : undefined;
  reservations?.useLaunchGeneration(launchGeneration);
  const launchRecords = new LaunchRecordStore(reservations === undefined ? undefined : (nodeId, ...agent) => {
    const generation = launchGeneration(nodeId);
    return generation === undefined ? undefined : reservations.withLaunchStore(false, launches => launches.lookup(nodeId, generation, ...agent));
  });
  const launchTarget = (nodeId: string): LaunchTarget | null | undefined => {
    const generation = launchGeneration(nodeId);
    const role = effectiveFleetRole(hostNodeId, nodeId, registry.snapshot.admitted);
    const management = role === "director" || role === "orchestrator";
    return generation === undefined ? (management ? null : undefined) : { nodeId, generation, management };
  };
  const reconcileRegistryLaunches = () => {
    ready = false;
    const generations = registry.admittedGenerations();
    reservations?.launches.transaction(() => reservations.launches.reconcile(nodeId => generations.get(nodeId)));
    ready = true;
  };
  return { launchGeneration, launchRecords, launchTarget, reconcileRegistryLaunches };
}

function composeRestartLaunches(reservations: LaneReservations | undefined, targetFor: (nodeId: string) => LaunchTarget | null | undefined,
  records: LaunchRecordStore): Pick<RestartHandlerOptions, "requireLaunchSlot" | "forgetLaunchModel"> {
  return {
    forgetLaunchModel: (nodeId, paneId) => {
      records.forgetModel(nodeId, paneId);
      reservations?.forgetLaunchModel(nodeId, paneId);
    },
    requireLaunchSlot: nodeId => {
      const target = targetFor(nodeId);
      if (target === null || (reservations === undefined && target?.management)) throw new ReservationRefused("Launch storage unavailable");
      if (target?.management) reservations!.requireLaunchSlot(target);
    },
  };
}

function composeLaunchRecovery(reservations: LaneReservations | undefined, consumer: FeedConsumer, registry: RevocableMachineRegistry,
  generationFor: (nodeId: string) => number | undefined, checkStartPane: ReturnType<typeof composeStartPaneCheck>, acceptingUsage: () => boolean) {
  const recover = async (nodeId: string) => {
    const inventory = consumer.liveFleetInventory(nodeId);
    if (inventory === undefined || inventory === "stale") return;
    for (const launch of reservations?.withLaunchStore(false, launches => launches.recoverable(nodeId)) ?? []) {
      const generation = generationFor(nodeId);
      if (launch.paneId === null || generation === undefined) continue;
      const waiting = (JSON.parse(launch.record) as AgentLaunchRecord).waitingStart;
      if (waiting === undefined ? generation !== launch.generation : launch.terminalId === null) continue;
      const terminalId = waiting === undefined ? null : launch.terminalId;
      if (inventory.agents.some(agent => terminalId === null ? agent.paneId === launch.paneId : agent.agentId === terminalId
        || (launch.cairnAgentId !== null && agent.cairnAgentIdStatus === "bound" && agent.cairnAgentId === launch.cairnAgentId))) continue;
      if (await checkStartPane(nodeId, launch.paneId, launch.phase !== "live", generation, terminalId, "sweep") === "missing"
        && acceptingUsage() && generationFor(nodeId) === generation) {
        reservations?.withLaunchStore(false, launches => launches.end(launch, launch.paneId, true));
      }
    }
  };
  let reconciling = false;
  return async () => {
    if (reservations === undefined || reconciling || !acceptingUsage()) return;
    reconciling = true;
    try {
      for (const nodeId of registry.admittedGenerations().keys()) await recover(nodeId);
    } finally { reconciling = false; }
  };
}

function composeStartPaneCheck(authority: MachineAuthorityRegistry, generationFor: (nodeId: string) => number | undefined, budget: number,
  clock = monotonicNowMs, timer: FenceReadinessTimer = (callback, delayMs) => {
    const timeout = setTimeout(callback, delayMs);
    return () => clearTimeout(timeout);
  },
) {
  return async (nodeId: string, paneId: string, fence = false, generation?: number, terminalId: string | null = null, purpose: "sweep" | "release" = "release"): Promise<"live" | "missing" | "unknown"> => {
    if (generation !== undefined && generationFor(nodeId) !== generation) return "unknown";
    const deadline = Deadline.after(budget, clock);
    if (terminalId !== null) {
      const result = await checkWaitingLaunchPane(authority, nodeId,
        { sessionKey: { nodeId, sessionId: "launch-recovery" }, ownerId: "launch-recovery", epoch: 0 }, { paneId, terminalId }, deadline, timer, purpose);
      return generation !== undefined && generationFor(nodeId) !== generation ? "unknown" : result;
    }
    const readPane = async () => {
      const { leg, acknowledgedFence, daemonGeneration } = authority.controlReadiness(nodeId);
      if (leg === undefined || acknowledgedFence === undefined || daemonGeneration === undefined) return "unknown" as const;
      const read = authority.dispatch(nodeId, { sessionKey: { nodeId, sessionId: "pane.occupancy" }, ownerId: "pane.occupancy", epoch: 0 },
        "pane.occupancy", { paneId }, { deadline, mutation: false });
      if (read.kind === "refused") return "unknown" as const;
      const { settlement } = await read.settled;
      if (!authority.ownsMutation(nodeId, leg, acknowledgedFence, daemonGeneration)
        || (generation !== undefined && generationFor(nodeId) !== generation)) return "unknown" as const;
      if (settlement.outcome === "ok") return startPaneStatus(settlement.result.status);
      return settlement.outcome === "refused" && typeof settlement.reason === "object" && settlement.reason !== null
        && "code" in settlement.reason && settlement.reason.code === "not-found" ? "missing" as const : "unknown" as const;
    };
    if (!fence) return await readPane();
    // An empty pane can still have a start waiting for the daemon.
    authority.flushUnresolvedMutations(nodeId, "launch-recovery");
    return await withCurrentFenceReadiness<ReturnType<typeof readPane> | "unknown">({ authority, nodeId, deadline, timer,
      runReady: readPane, onTimedOut: () => "unknown", onWaitRejected: () => "unknown" });
  };
}

/** Roster rows as a parent is chosen from them: a role stored since the last listing already counts. */
function parentCandidates(consumer: FeedConsumer, readParentRoles: () => ReadonlyMap<string, AgentRole>) {
  const roles = readParentRoles();
  return consumer.getRoster().map(({ nodeId, message: { parentRef, role, ...message } }) => {
    // Parent lookup uses the raw Herdr name instead of the row's display label.
    const agent = { ...message, nodeId, name: message.agentName ?? "" };
    const ref = stableAgentRef(agent);
    const storedRole = ref === undefined ? undefined : roles.get(fleetParentRefKey(fleetParentRefFromWire(ref)));
    const parentRole = isGroupLeader(storedRole) ? storedRole : role;
    return {
      ...agent,
      ...(parentRef === undefined ? {} : { parentRef: fleetParentRefFromWire(parentRef) }),
      ...(parentRole === undefined ? {} : { role: parentRole }),
    };
  });
}

function composeReadinessStarts(statePath: string, sessionTickets: SessionTicketStore, reservations: LaneReservations | undefined,
  diagnostics: (message: string) => void, afterOpen: ((start: () => void) => void) | undefined): ReadinessStartStore {
  const starts = new ReadinessStartStore({
    path: `${statePath}.readiness-starts.sqlite`, ...(afterOpen === undefined ? {} : { afterOpen }),
    lookup: resumeTicketLookup(sessionTickets, reservations),
    proofs: reservations === undefined ? undefined : () => reservations.attemptProofs(),
    onDiagnostic: (message, error) => diagnostics(`${message}: ${error instanceof Error ? error.message : "store error"}`),
  });
  reservations?.onAttemptProof((attemptId, outcome) => { starts.settled(attemptId, outcome); });
  return starts;
}

async function knownMergeRepository(store: ArchitectureStore | undefined, stops: LiftedStopStore, key: string, id?: number | null) {
  const names = await store?.list();
  return names?.kind !== "unreadable" && (names?.repositories.some(({ repository }) => repository === key) === true || id !== null && stops.hasMergeStops(key, id));
}
const mergeSwitchLookup = (github: GitHubMergeReader | undefined, stopping: AbortSignal) => github &&
  ((repository: string, enabled: boolean) => mergeSwitchTarget(github, repository, enabled, AbortSignal.any([stopping, AbortSignal.timeout(PULL_REQUEST_READ_DEADLINE_MS)])));

function composeStopsPullReader(
  github: GitHubMergeReader | undefined,
  reviews: HostReviewRead | undefined,
  store: () => TrackedWorkStore | undefined,
  lifts: LiftedStopStore,
  waitingPullRequests: WaitingPullRequests,
  shutdown: AbortSignal,
  diagnostics: (message: unknown) => void,
  designDecision: PullDesignDecisionReader,
  verificationPackets: Parameters<typeof createReadPullNow>[0]["verificationPackets"],
  merge: NonNullable<Parameters<typeof createReadPullNow>[0]["merge"]>,
) {
  if (github === undefined) return [] as const;
  const reader = (mergeOptions?: typeof merge) => createReadPullNow({
    github, reviews, store, lifts, designDecision, verificationPackets, omitLinear: true, ...(mergeOptions && { merge: mergeOptions }),
    onReading: (repository, number, reading) => waitingPullRequests.record(repository, number, reading),
    linkScopesToRead: () => [], ticketReads: new KeptReads(0), choose: () => ({ refusal: "unavailable" }),
    schedule: (delayMs, callback) => { const timer = setTimeout(callback, delayMs).unref(); return () => clearTimeout(timer); },
    shutdown, diagnostics,
  });
  return [reader(), { read: reader(merge), github }] as const;
}

function composeReadinessOpenPulls(
  github: GitHubMergeReader | undefined,
  store: ReadinessOpenPullsStore,
  trackedStore: () => TrackedWorkStore | undefined,
  readPull: ReadPullNow | undefined,
  reviews: HostReviewRead | undefined,
  appVault: CredentialVault | undefined,
  diagnostics: (message: string) => void,
  decisionsHash: () => string,
): ReadinessOpenPullsLoop | undefined {
  if (github === undefined || readPull === undefined) return undefined;
  return new ReadinessOpenPullsLoop({
    github,
    store,
    readiness: {
      github, readPull, decisionsHash,
      reviews,
      installed: (signal) => appVault === undefined ? Promise.resolve({ repositories: new Map(), incomplete: false })
        : installedCheckRepositories(appVault, signal),
      present: (repository) => storedRepositoryNames(trackedStore()).present(repository),
    },
    onDiagnostic: (message, error) => diagnostics(error === undefined ? message : `${message}: ${error instanceof Error ? error.message : "read error"}`),
  });
}

/** Each recorded start with a ticket is judged beside it; with the start switch on, the start waits for the answer. */
function judgeRecordedStarts(starts: ReadinessStartStore, tracked: () => TrackedWorkAccess | undefined, sessions: SessionTicketStore,
  attempts: LaneReservations | undefined, lifts: LiftedStopStore, diagnostics: (message: string) => void): void {
  const report = (message: unknown) => diagnostics(message instanceof Error ? message.message : String(message));
  starts.judgeWith(createStartJudge({
    reasons: () => tracked()?.startReasons,
    lifts: (issue) => lifts.list({ kind: "start", ...issue }),
    earlier: {
      attempts: attempts ?? { workedOn: () => "unread", sessionWorkedOn: () => "unread" },
      sessions,
      starts,
      pulls: async (issue, beforeMs, signal) => await tracked()?.startPulls?.(issue, beforeMs, signal) ?? "unread",
    },
    save: (start, judgment) => { starts.judged(start, judgment); },
    schedule: (delayMs, callback) => {
      const timer = setTimeout(callback, delayMs).unref();
      return () => clearTimeout(timer);
    },
    diagnostics: report,
  }));
}

function composedSpawnHandler(options: Pick<ConstructorParameters<typeof SpawnHandler>[0], "readDecisionStart" | "resumeTicket" | "decisionNotice"> & Readonly<{
  starts: ReadinessStartStore;
  startStops: LiftedStopStore;
  reservations: LaneReservations | undefined;
  launchTarget(nodeId: string): LaunchTarget | null | undefined;
  bulkMoves: BulkMoves | undefined;
  accountRefusalFor: (nodeId: string, kind: string) => string | undefined;
  gatewayStartRefusal: ReturnType<typeof createGatewayStartRefusal>;
  paidKeyRefusalFor: ReturnType<typeof createPaidKeyRefusal>;
  readPaidModel: (nodeId: string, payload: AgentPaidModelReadActionPayload) => Promise<AgentPaidModelReadResult>;
  config: CairnConfig;
  consumer: FeedConsumer;
  readParentRoles: () => ReadonlyMap<string, AgentRole>;
  successor: HarnessSuccessor;
  senderIdentity: SenderIdentityStore;
  diagnostics: (message: unknown) => void;
  uplink: ConnectorUplinkServer | undefined;
  machineAuthority: MachineAuthorityRegistry;
  directoryResolver: DirectoryResolverPort;
  agentArgs: readonly string[];
  launchRecords: LaunchRecordStore;
  readSpawnProfile: ReadSpawnProfile;
  fenceReadinessTimer?: FenceReadinessTimer | undefined;
  fenceReadinessClock?: MonotonicClock | undefined;
}>) {
  options.reservations?.useLiveFleet(nodeId => options.consumer.liveFleetInventory(nodeId));
  const uplink = options.uplink;
  const machineAuthority = options.machineAuthority;
  const managedRoute = (nodeId: string, name: string) => {
    const kind = supportedAgentKindFor(name);
    if (kind === undefined) return undefined;
    const status = uplink?.launchRoutesFor(nodeId)?.[kind]?.route;
    if (status === "unusable") return undefined;
    return uplink?.managedRoutesFor(nodeId)?.[kind];
  };
  const remotePort = new RemoteSpawnPort({
    managedRouteFor: managedRoute,
    geminiRouteFor: (nodeId) => uplink?.launchRoutesFor(nodeId)?.gemini,
    launchTracking: { reservations: options.reservations, target: options.launchTarget },
    authority: machineAuthority,
    records: options.consumer,
    capabilitiesFor: (nodeId) => uplink?.actionCapabilitiesFor(nodeId) ?? [],
    // A pending fence raise hides agent.start.attempt from capabilitiesFor; whether a start reads its settlement follows the leg's offer.
    offeredCapabilitiesFor: (nodeId) => uplink?.offeredCapabilitiesFor(nodeId) ?? [],
    protocolFor: (nodeId) => uplink?.controlProtocolFor(nodeId),
    readSpawnProfile: options.readSpawnProfile,
    feedGenerationFor: composedFeedGenerationFor(options),
    callDeadlineMs: options.config.spawn.daemonCallTimeoutMilliseconds,
    createdEntryLifetimeMs: remoteSpawnOwnershipLifetimeMs(options.config.spawn),
    fenceReadinessTimer: options.fenceReadinessTimer,
    fenceReadinessClock: options.fenceReadinessClock,
    timer: (callback, delayMs) => {
      const timeout = setTimeout(callback, delayMs);
      return () => clearTimeout(timeout);
    },
    onDiagnostic: options.diagnostics,
  });
  const spawnDirectoryResolver = createSpawnDirectoryResolver({
    directoryResolver: options.directoryResolver,
  });
  const handler = new SpawnHandler({
    starts: options.starts,
    startStops: options.startStops,
    readDecisionStart: options.readDecisionStart!, resumeTicket: options.resumeTicket!, decisionNotice: options.decisionNotice!,
    ...(options.reservations === undefined ? {} : { reservations: options.reservations }),
    readStartAttempt: (nodeId, id, revoke) => remotePort.recoverAttempt(nodeId, id, revoke),
    placement: {
      nodes: () => uplink?.controlNodeIds() ?? [],
      read(nodeId, name) {
        const kind = supportedAgentKindFor(name);
        if (kind === undefined) return "Connector route confirmation unavailable";
        // A missing program is said first: no route would help that machine.
        const harness = uplink?.harnessFor(nodeId);
        const program = harness?.freshness === "current"
          ? harness.report?.[kind === "claude" ? "claudeCode" : kind === "gemini" ? "agy" : kind] : undefined;
        const presence = uplink?.agentCliPresenceFor(nodeId)?.[kind];
        if (presence === "missing" || (presence !== "present" || kind !== "gemini" || program?.source !== "pane")
          && program?.status === "unknown" && program.reason === "not-installed") {
          return agentCliRefusalLine(`${kind}-cli-missing`, nodeId);
        }
        const launchStatus = uplink?.launchRoutesFor(nodeId)?.[kind];
        if (launchStatus?.route === "unusable") return `Launch route unavailable (${launchStatus.reason})`;
        const route = managedRoute(nodeId, kind);
        if (route === undefined) return unqualifiedRouteReason(kind, route) ?? "Connector route confirmation unavailable";
        const hold = options.bulkMoves?.holdForPlacement(nodeId);
        if (hold === "held") return "Source held for move";
        if (hold !== "clear") return "Source admission unavailable";
        const { leg, daemonGeneration } = machineAuthority.controlReadiness(nodeId);
        if (leg === undefined || daemonGeneration === undefined) return "Connector not ready";
        const runtime = uplink?.controlHarnessVersion(nodeId, kind);
        if (runtime === undefined) return "Runtime unavailable";
        if (remotePort.missingSpawnCapability(nodeId) !== undefined) return "Connector cannot launch";
        if (uplink?.offeredCapabilitiesFor(nodeId).includes("directory.resolve") !== true) {
          return "Workspace resolution unavailable";
        }
        return { leg, daemonGeneration, runtime, route };
      },
    },
    machines: {
      isConnected: (nodeId) => uplink?.hasControlLeg(nodeId) === true,
    },
    port: remotePort,
    directoryResolver: spawnDirectoryResolver,
    startTimeoutMs: options.config.spawn.startTimeoutMilliseconds,
    readinessTimeoutMs: options.config.spawn.readinessTimeoutMilliseconds,
    daemonCallTimeoutMs: options.config.spawn.daemonCallTimeoutMilliseconds,
    onDiagnostic: options.diagnostics,
    agentArgs: options.agentArgs,
    beginManagedLaunch: (nodeId, requestId, target) => options.consumer.beginManagedLaunch(nodeId, requestId, target),
    recordLaunch: (nodeId, paneId, launch) => {
      options.launchRecords.record(nodeId, paneId, launch);
      options.reservations?.describeLaunch(nodeId, paneId, launch);
    },
    forgetLaunch: (nodeId, paneId) => {
      options.launchRecords.forget(nodeId, paneId);
    },
    parentRoster: () => parentCandidates(options.consumer, options.readParentRoles).filter(agent => {
      const ref = stableAgentRef(agent);
      return ref === undefined || options.successor(ref) === undefined;
    }),
    supportsQualifiedGrouping: (nodeId) => uplink?.supportsQualifiedGrouping(nodeId) === true,
    launchRouteFor: (nodeId, name) => {
      const kind = supportedAgentKindFor(name);
      return kind === undefined ? undefined : uplink?.launchRoutesFor(nodeId)?.[kind];
    },
    accountRefusalFor: options.accountRefusalFor,
    gatewayStartRefusal: options.gatewayStartRefusal,
    paidKeyRefusalFor: options.paidKeyRefusalFor,
    readPaidModel: options.readPaidModel,
    bypassFor: (nodeId) => uplink?.bypassFor(nodeId),
    museReadFor: (nodeId) => uplink?.museReadFor(nodeId) === true,
    resumeFor: (nodeId) => uplink?.resumeFor(nodeId) === true,
    storedRoleFor: storedRoleLookup(options.senderIdentity, options.diagnostics),
    resumeRolesFor: resumeRolesLookup(options.senderIdentity, options.diagnostics),
    conditionalCloseFor: (nodeId) => uplink?.conditionalPaneCloseFor(nodeId) === true,
    openSessionFor: (nodeId, sessionId) => {
      const open = options.consumer.getRoster().find((entry) => entry.nodeId === nodeId && entry.message.sessionId === sessionId);
      return open === undefined ? undefined : { name: open.message.name };
    },
  });
  return {
    handler,
    // The pass reads its rows one at a time, so a fence wait on each would stall the rest.
    recover: async () => await options.reservations?.recover(async (row) => {
      const proof = await remotePort.recoverAttempt(row.request.nodeId, row.id, true, undefined, { waitForFenceAcknowledgement: false });
      return proof === undefined ? undefined : await remotePort.checkPaneGone(row, proof);
    }),
  };
}

function composedAnswerPort(options: Readonly<{
  config: CairnConfig;
  uplink: ConnectorUplinkServer | undefined;
  machineAuthority: MachineAuthorityRegistry;
  callDeadlineMs?: number;
  timer?: FenceReadinessTimer | undefined;
  clock?: MonotonicClock | undefined;
}>): ReturnType<typeof createRemoteAnswerPort> {
  return createRemoteAnswerPort({
    authority: options.machineAuthority,
    capabilitiesFor: (nodeId) => options.uplink?.actionCapabilitiesFor(nodeId) ?? [],
    isConnectedFor: (nodeId) => options.uplink?.hasControlLeg(nodeId) === true,
    callDeadlineMs: options.callDeadlineMs ?? options.config.kill.daemonCallTimeoutMilliseconds,
    timer: options.timer,
    clock: options.clock,
  });
}

/**
 * Whether the revocation document can be loaded at all. A failure is reported with the recovery step
 * and answered by closing the fleet leg, never by carrying on with an empty revoked set.
 */
async function revocationStateIsReadable(
  store: RevocationStore,
  statePath: string,
  diagnostics: (message: unknown) => void,
): Promise<boolean> {
  try {
    await store.read();
    return true;
  } catch (error: unknown) {
    if (error instanceof RevocationStateUnsupportedVersionError) {
      diagnostics(`Fleet uplink disabled at ${statePath}: ${error.message}. Upgrade the sidecar to a writer for this version.`);
      return false;
    }
    diagnostics(error);
    diagnostics(
      `the fleet revocation state at ${statePath} could not be read, so no connector is admitted and the uplink is not listening; the browser keeps being served. Recovery: restore that file from a backup, or remove it to start a fresh revocation history, then restart the sidecar.`,
    );
    return false;
  }
}
