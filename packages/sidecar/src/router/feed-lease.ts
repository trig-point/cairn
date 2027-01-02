import type { AgentLaunchRecord } from "../feed/launch-records.ts";
import type { operatorStartRole } from "../director-role.ts";
import type { MonotonicClock } from "@cairn/herdr-client";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  AgentFeedSubscribeMessage,
  AgentFeedUnsubscribeMessage,
  AgentKillMessage,
  AgentKillReportMessage,
  AgentKillStalledMessage,
  AgentQuestionAnswerMessage,
  AgentSpawnMessage,
  AgentSpawnedMessage,
  AgentSpawnManagedMessage,
  AgentSpawnReleaseMessage,
  AgentSpawnStuckListMessage,
  ErrorMessage,
  LeaseClaimMessage,
  LeaseRenewMessage,
  LeaseReleaseMessage,
  LeaseGrantedMessage,
  LeaseRejectedMessage,
  LeaseReleasedMessage,
  OccurrenceKeysMessage,
  PaneAttachMessage,
  PaneDetachMessage,
  PaneRecentReadMessage,
  AgentSessionsListMessage,
  TranscriptItemReadMessage,
  TranscriptReadMessage,
  SessionKeysMessage,
  SessionInputMessage,
  SessionPromptMessage,
  ServerMessage,
  PaneResizeMessage,
  PromptSender,
  AgentForgetMessage,
  AgentRenameMessage,
  AgentParentSetMessage,
  AgentTicketSetMessage,
  AgentModelRestartMessage,
  AgentSpeedRestartMessage,
  AgentRestartMessage,
  GlossaryDefineMessage,
} from "@cairn/contract";
import { CHECK_AGENT_MODELS, isGroupLeader, isSetupCheckAgentName, oneShotRefusal, orchestratorStartRefusal, roleForAgentName, isDirectStartKind, } from "@cairn/contract";
import {
  leaseRejectedSchema,
  LEASE_RENEW_CAPABILITY,
  SETUP_PROBE_DIRECTORY,
  NO_CORPUS_CONFIGURED_MESSAGE,
} from "@cairn/contract";
import { DEFAULT_LEASE_RESUME_WINDOW_MILLISECONDS } from "@cairn/contract/config";
import { isLiveAutomation, isLiveOperator } from "../access/index.ts";
import type { TerminalProtection } from "../terminal-record.ts";
import type { LaneReservations } from "../spawn/reservations.ts";
import { ticketTeamRefusal } from "../spawn/ticket-team.ts";
import type { QuestionAnswerHandler } from "../answer/index.ts";
import {
  attachPane,
  isRecoverableStreamFailure,
  PaneAttachCancelledError,
  type PaneAttachClient,
  type PaneFrameRing,
  type PaneFrameSource,
  type PaneStreamMessage,
} from "../attach/index.ts";
import type { PaneResizeHandler } from "../resize/index.ts";
import type { AgentForgetHandler } from "../forget/index.ts";
import type { AgentRenameHandler } from "../rename/index.ts";
import type { AgentParentHandler } from "../parent/index.ts";
import type { AgentTicketHandler } from "../ticket/index.ts";
import type { AgentRestartHandler } from "../restart/index.ts";
import { type CorpusApprovalMessage } from "@cairn/contract";
import type { CorpusApprovalHandler } from "../corpus-approval/index.ts";
import type { CorpusInboxHandler, CorpusInboxRequest } from "../corpus-inbox/index.ts";
import {
  UnavailablePaneSourceProvider,
  type PaneSourceProvider,
  type PaneSourceTarget,
} from "../attach/pane-sources.ts";
import { FeedConsumer, type FeedSubscription } from "../feed/index.ts";
import {
  LeaseRegistry,
  OccurrenceLeaseLifecycle,
  occurrenceIdFromLeaseKey,
  occurrenceLeaseKey,
  type LeaseClaimResult,
  type LeaseKey,
  type LeaseTransitionEvent,
  type LeaseTakeover,
} from "../lease/index.ts";
import {
  OwnerIdentityRegistry,
  type OwnerIdentity,
  type OwnerIdentityScheduler,
} from "../handshake/owner-identity.ts";
import { isLaneTicketKey, isSessionCommandText } from "@cairn/contract/fleet";
import { MODEL_SWITCH_WAYS, modelSwitchTarget, supportedAgentKindFor } from "@cairn/contract";
import type { SessionInputHandler, TakeoverStep } from "../input/index.ts";
import type { SenderIdentityStore } from "../sender-identity.ts";
import type { DirectoryListingPort } from "../directory/index.ts";
import {
  type PaneRecentReader,
} from "../pane-recent/index.ts";
import { createPaneStreamLog, type createTerminalView, type PaneStreamLog } from "../terminal-view.ts";
import type { SessionListReader } from "../session-list/index.ts";
import {
  type SessionTranscriptReader,
} from "../transcript/index.ts";
import type { DirectoryResolverPort } from "@cairn/herdr-client";
import type { DirectoryListMessage, DirectoryResolveMessage } from "@cairn/contract";
import type { CorpusReaderPort } from "../corpus/index.ts";
import type { CorpusPublicationSource } from "../corpus-publication/store.ts";
import { isWebSpawnConnection, logWebSpawn, spawnLogRequestId, spawnLogTarget } from "./spawn-log.ts";
import type { ReportPrompts } from "./report-prompts.ts";
import type { CorpusTraversalOwner } from "../corpus/traversal.ts";
import type {
  CorpusListMessage,
  CorpusCancelMessage,
  CorpusPrefixesMessage,
  CorpusReadMessage,
  CorpusStatusMessage,
  CorpusPublicationMessage,
} from "@cairn/contract";
import { FEED_LOST_BEFORE_KILL_WRITE, type SessionKillHandler } from "../kill/index.ts";
import { agentStopPermission, type OrchestratorStop } from "../kill/agent-permission.ts";
import type { GlossaryDefiner } from "../glossary/index.ts";
import type { SpawnHandler, SpawnRequester, StartSource } from "../spawn/index.ts";
import { type ReadSpawnProfile } from "../connector-uplink/agent-profile.ts";
import { isAutomationConnection, usesBrowserDisplay, type RouterDispositionTable, type RouterDiagnostics, type RouterHandlerContext } from "./router.ts";

export type PaneAttachRuntimeOptions = Readonly<{
  maxQueueBytes: number;
  stalledSendTimeoutMs: number;
  maxFrameRingBytes: number;
  rebaselineTimeoutMs: number;
}>;

type RouterTerminalProtection = Pick<TerminalProtection, "feedView" | "hidesLease" | "requestRefusal">;

export type FeedLeaseRouterControllerOptions = Readonly<{
  leaseResumeWindowMs?: number;
  ownerIdentityScheduler?: OwnerIdentityScheduler;
  paneSources?: PaneSourceProvider;
  paneAttachOptions?: PaneAttachRuntimeOptions;
  monotonicNow?: MonotonicClock | undefined;
  inputHandler?: SessionInputHandler;
  sessionCommandRecords?: Pick<SenderIdentityStore, "beginAgentCommand">;
  reportPrompts?: ReportPrompts;
  resolvePromptSender?: (message: SessionPromptMessage, context: RouterHandlerContext) => PromptSender | undefined;
  resizeHandler?: PaneResizeHandler;
  forgetHandler?: AgentForgetHandler;
  renameHandler?: AgentRenameHandler;
  parentHandler?: AgentParentHandler;
  ticketHandler?: AgentTicketHandler;
  restartHandler?: AgentRestartHandler;
  corpusInboxHandler?: CorpusInboxHandler;
  corpusApprovalHandler?: CorpusApprovalHandler;
  spawnHandler?: SpawnHandler;
  readSpawnProfile?: ReadSpawnProfile;
  lacksTeam?: (teamKey: string) => Promise<boolean>;
  /** Saves the role the operator chose for one start. */
  startRole?: () => ReturnType<typeof operatorStartRole>;
  killHandler?: SessionKillHandler;
  orchestratorStop?: OrchestratorStop;
  startRelease?: (Pick<LaneReservations, "previewStartRelease" | "releaseStart"> & Partial<Pick<LaneReservations, "launchForRelease" | "startEnded" | "currentLaunchGeneration">>) | undefined;
  listStuckStarts?: LaneReservations["listStuckStarts"] | undefined;
  checkStartPane?: (nodeId: string, paneId: string, fence?: boolean, generation?: number, terminalId?: string | null, purpose?: "sweep" | "release") => Promise<"live" | "missing" | "unknown">;
  answerHandler?: QuestionAnswerHandler;
  directoryListingPort?: DirectoryListingPort;
  directoryResolverPort?: DirectoryResolverPort;
  corpusReaderPort?: CorpusReaderPort;
  /** The canonical machine's publication evidence, answered to corpus.publication; absent, that request is unsupported. */
  corpusPublication?: CorpusPublicationSource;
  // The config names no corpus: every corpus request answers no-corpus instead of reading a tree (CAI-2060).
  noCorpusConfigured?: boolean;
  paneRecentReader?: Pick<PaneRecentReader, "read">;
  terminalView?: Pick<ReturnType<typeof createTerminalView>, "attach" | "detach" | "resize" | "disconnect">;
  sessionListReader?: Pick<SessionListReader, "list">;
  transcriptReader?: TranscriptReaderPort;
  glossary?: GlossaryDefiner;
}>;

type SetupRoute = Readonly<{
  nodeId: string;
  sessionId?: string | undefined;
  occurrenceId?: string | undefined;
  paneId?: string | undefined;
  agentId?: string | undefined;
  takeover?: boolean | undefined;
}>;

type TranscriptReaderPort = Pick<SessionTranscriptReader, "read"> & Partial<Pick<SessionTranscriptReader, "readItem">>;

function isSetupSpawn(message: AgentSpawnMessage): boolean {
  return (message.kind === "claude" || message.kind === "codex" || message.kind === "gemini")
    && isSetupCheckAgentName(message.name)
    && message.workingDirectory === SETUP_PROBE_DIRECTORY
    && message.parentAgentId === null && message.parentNodeId === undefined
    && message.resumeSessionId === undefined && message.model === CHECK_AGENT_MODELS[message.kind].model
    && message.effort === CHECK_AGENT_MODELS[message.kind].effort && message.permissionMode === undefined && message.paidKey === undefined;
}

type PaneAttachment = {
  readonly key: string;
  readonly context: RouterHandlerContext;
  readonly requestId: string;
  readonly geometry: PaneAttachMessage["geometry"];
  readonly target: PaneSourceTarget;
  readonly wireAddress:
    | Readonly<{ sessionId: string }>
    | Readonly<{ occurrenceId: string }>;
  readonly source: PaneFrameSource;
  readonly abortController: AbortController;
  released: boolean;
  acknowledgementSent: boolean;
  readonly log: PaneStreamLog;
};

type NoCorpusRequestType =
  | "corpus.read"
  | "corpus.list"
  | "corpus.prefixes"
  | "corpus.status"
  | "corpus.inbox"
  | "corpus.promote"
  | "corpus.discard"
  | "corpus.publication";

// Unknown and completed IDs are indistinguishable, so keep only the newest 64 speculative cancels.
const MAX_QUEUED_CORPUS_CANCELLATIONS = 64;

function webSpawnOutcome(response: ServerMessage): string {
  switch (response.type) {
    case "error": return response.code;
    case "agent.spawned": return "spawned";
    case "agent.spawn.pending": return "pending";
    case "agent.spawn.placement":
      if (response.result !== undefined) return "spawned";
      if (response.status === "replay") return "unknown";
      if (response.status === "confirm") return "pending";
      return response.status === "consumed" && response.message === undefined ? "pending" : "error";
    default: return "error";
  }
}

export class FeedLeaseRouterController {
  private readonly feedConsumer: FeedConsumer;
  private readonly leases: LeaseRegistry;
  private readonly setupTargets = new WeakMap<RouterHandlerContext, AgentSpawnedMessage | null>();
  private readonly setupFeedLost = new WeakSet<RouterHandlerContext>();
  private readonly setupTargetMissing = new WeakMap<RouterHandlerContext, string>();
  private readonly contexts = new Map<string, Set<RouterHandlerContext>>();
  private readonly resumableBrowserViews = new Set<string>();
  private readonly feedSubscriptions = new Map<RouterHandlerContext, Map<string, FeedSubscription>>();
  private readonly connectionAborts = new Map<RouterHandlerContext, AbortController>();
  private readonly ownerIdentities: OwnerIdentityRegistry;
  private readonly paneSources: PaneSourceProvider;
  private readonly paneAttachOptions: PaneAttachRuntimeOptions | undefined;
  private readonly inputHandler: SessionInputHandler | undefined;
  private readonly sessionCommandRecords: FeedLeaseRouterControllerOptions["sessionCommandRecords"];
  private readonly reportPrompts: ReportPrompts | undefined;
  private readonly resolvePromptSender: FeedLeaseRouterControllerOptions["resolvePromptSender"];
  private readonly resizeHandler: PaneResizeHandler | undefined;
  private readonly forgetHandler: AgentForgetHandler | undefined;
  private readonly renameHandler: AgentRenameHandler | undefined;
  private readonly parentHandler: AgentParentHandler | undefined;
  private readonly ticketHandler: AgentTicketHandler | undefined;
  private readonly restartHandler: AgentRestartHandler | undefined;
  private readonly corpusInboxHandler: CorpusInboxHandler | undefined;
  private readonly corpusApprovalHandler: CorpusApprovalHandler | undefined;
  private readonly spawnHandler: SpawnHandler | undefined;
  private readonly readSpawnProfile: ReadSpawnProfile | undefined;
  private readonly lacksTeam: ((teamKey: string) => Promise<boolean>) | undefined;
  private readonly startRole: (() => ReturnType<typeof operatorStartRole>) | undefined;
  private readonly killHandler: SessionKillHandler | undefined;
  private readonly orchestratorStop: OrchestratorStop | undefined;
  private readonly startRelease: FeedLeaseRouterControllerOptions["startRelease"];
  private readonly listStuckStarts: FeedLeaseRouterControllerOptions["listStuckStarts"];
  private readonly checkStartPane: FeedLeaseRouterControllerOptions["checkStartPane"];
  private readonly startReleaseKey = randomBytes(32);
  private readonly answerHandler: QuestionAnswerHandler | undefined;
  private readonly directoryListingPort: DirectoryListingPort | undefined;
  private readonly directoryResolverPort: DirectoryResolverPort | undefined;
  private readonly corpusReaderPort: CorpusReaderPort | undefined;
  private readonly corpusPublication: CorpusPublicationSource | undefined;
  private readonly noCorpusConfigured: boolean;
  private readonly paneRecentReader: Pick<PaneRecentReader, "read"> | undefined;
  private readonly terminalView: FeedLeaseRouterControllerOptions["terminalView"];
  private readonly sessionListReader: Pick<SessionListReader, "list"> | undefined;
  private readonly transcriptReader: TranscriptReaderPort | undefined;
  private readonly glossary: GlossaryDefiner | undefined;
  private readonly corpusTraversalOwners = new Map<RouterHandlerContext, CorpusTraversalOwner>();
  private readonly corpusReadControllers = new Map<RouterHandlerContext, Map<string, AbortController>>();
  private readonly cancelledCorpusReads = new Map<RouterHandlerContext, Set<string>>();
  private readonly paneAttachments = new Map<string, PaneAttachment>();
  private readonly connectionKeys = new WeakMap<RouterHandlerContext, number>();
  private nextConnectionKey = 0;
  private readonly removeLeaseListener: () => void;
  private readonly occurrenceLeaseLifecycle: OccurrenceLeaseLifecycle;
  private readonly removeOccurrenceFeedListener: () => void;
  private readonly removeRosterCompleteListener: () => void;
  private readonly diagnostics: RouterDiagnostics;
  private readonly openPaneStreamLog: ReturnType<typeof createPaneStreamLog>;
  private claimingContext: RouterHandlerContext | undefined;
  private closed = false;

  public constructor(
    feedConsumer: FeedConsumer,
    leases: LeaseRegistry,
    diagnostics: RouterDiagnostics = console.error,
    options: FeedLeaseRouterControllerOptions = {},
  ) {
    this.feedConsumer = feedConsumer;
    this.leases = leases;
    this.diagnostics = diagnostics;
    this.openPaneStreamLog = createPaneStreamLog(diagnostics, options.monotonicNow);
    this.paneSources = options.paneSources ?? new UnavailablePaneSourceProvider();
    this.paneAttachOptions = options.paneAttachOptions;
    this.inputHandler = options.inputHandler;
    this.sessionCommandRecords = options.sessionCommandRecords;
    this.reportPrompts = options.reportPrompts;
    this.resolvePromptSender = options.resolvePromptSender;
    this.resizeHandler = options.resizeHandler;
    this.forgetHandler = options.forgetHandler;
    this.renameHandler = options.renameHandler;
    this.parentHandler = options.parentHandler;
    this.ticketHandler = options.ticketHandler;
    this.restartHandler = options.restartHandler;
    this.corpusInboxHandler = options.corpusInboxHandler;
    this.corpusApprovalHandler = options.corpusApprovalHandler;
    this.spawnHandler = options.spawnHandler;
    this.readSpawnProfile = options.readSpawnProfile;
    this.lacksTeam = options.lacksTeam;
    this.startRole = options.startRole;
    this.killHandler = options.killHandler;
    this.orchestratorStop = options.orchestratorStop;
    this.startRelease = options.startRelease;
    this.listStuckStarts = options.listStuckStarts;
    this.checkStartPane = options.checkStartPane;
    this.answerHandler = options.answerHandler;
    this.directoryListingPort = options.directoryListingPort;
    this.directoryResolverPort = options.directoryResolverPort;
    this.corpusReaderPort = options.corpusReaderPort;
    this.corpusPublication = options.corpusPublication;
    this.noCorpusConfigured = options.noCorpusConfigured === true;
    this.paneRecentReader = options.paneRecentReader;
    this.terminalView = options.terminalView;
    this.sessionListReader = options.sessionListReader;
    this.transcriptReader = options.transcriptReader;
    this.glossary = options.glossary;
    this.ownerIdentities = new OwnerIdentityRegistry({
      resumeWindowMs: options.leaseResumeWindowMs ?? DEFAULT_LEASE_RESUME_WINDOW_MILLISECONDS,
      onResumeWindowClosed: (ownerId) => {
        this.resumableBrowserViews.delete(ownerId);
        this.leases.disconnect(ownerId);
      },
      ...(options.ownerIdentityScheduler === undefined
        ? {}
        : { schedule: options.ownerIdentityScheduler }),
    });
    this.removeLeaseListener = leases.onLeaseEvent((event) => this.broadcastLeaseEvent(event));
    this.occurrenceLeaseLifecycle = new OccurrenceLeaseLifecycle(
      leases,
      (ownerId, nodeId, message) => {
        for (const context of this.contexts.get(ownerId) ?? []) {
          context.send({ ...message, nodeId });
        }
      },
      (nodeId) => feedConsumer.rosterTargets(nodeId),
    );
    this.removeOccurrenceFeedListener = feedConsumer.subscribe((observation) => {
      const message = observation.message;
      if (message.type !== "agent.feed.status") {
        this.occurrenceLeaseLifecycle.observe({ nodeId: observation.nodeId, message });
      }
      for (const contexts of this.contexts.values()) for (const context of contexts) {
        const target = this.setupTargets.get(context);
        if (target == null || target.nodeId !== observation.nodeId) continue;
        if (message.type === "agent.feed.status" && message.status === "feed-unavailable") this.setupFeedLost.add(context);
        if (message.type === "agent.state" && message.occurrenceId === target.occurrenceId
          && message.agentId === target.agentId && message.paneId === target.paneId && message.sessionId !== null) {
          this.setupTargets.set(context, { ...target, sessionId: message.sessionId });
        }
      }
    });
    this.removeRosterCompleteListener = feedConsumer.onRosterComplete((nodeId) => {
      this.occurrenceLeaseLifecycle.reconcileRoster(nodeId);
      for (const contexts of this.contexts.values()) for (const context of contexts) {
        const target = this.setupTargets.get(context);
        if (target == null || target.nodeId !== nodeId || !this.setupFeedLost.has(context)) continue;
        const entry = feedConsumer.rosterTargets(nodeId)?.find(row => row.terminalId === target.agentId
          && feedConsumer.locateOccurrence(nodeId, row.occurrenceId)?.paneId === target.paneId);
        if (entry === undefined) this.setupTargetMissing.set(context, "The check's agent was not found after the reconnect.");
        else if (target.sessionId === null || (entry.sessionId !== undefined && entry.sessionId !== target.sessionId)) {
          this.setupTargetMissing.set(context, "The check's agent could not be identified after the reconnect.");
        } else if (entry.sessionId === undefined) continue;
        else this.setupTargets.set(context, { ...target, occurrenceId: entry.occurrenceId });
        this.setupFeedLost.delete(context);
      }
    });
  }

  public createDispositionTable(
    directorInbox: RouterDispositionTable["director.inbox.request"] = { kind: "unsupported" },
    agentInbox: RouterDispositionTable["agent.inbox.request"] = { kind: "unsupported" },
  ): RouterDispositionTable {
    const table = this.configuredDispositionTable(directorInbox, agentInbox);
    return this.noCorpusConfigured ? { ...table, ...this.noCorpusDispositions() } : table;
  }

  private configuredDispositionTable(directorInbox: RouterDispositionTable["director.inbox.request"],
    agentInbox: RouterDispositionTable["agent.inbox.request"]): RouterDispositionTable {
    const spawn: RouterDispositionTable["agent.spawn"] & RouterDispositionTable["agent.spawn.managed"] = this.spawnHandler === undefined
      ? { kind: "unsupported" }
      : { kind: "handler", handle: (message: AgentSpawnMessage | AgentSpawnManagedMessage, context: RouterHandlerContext) => this.spawnAgent(message, context) };
    return {
      hello: { kind: "unsupported" },
      "profile.read": { kind: "unsupported" },
      "profile.propose": { kind: "unsupported" },
      "usage.get": { kind: "unsupported" },
      "fleet.rail-groups.request": { kind: "unsupported" },
      "terminal.open": { kind: "unsupported" },
      "terminal.close": { kind: "unsupported" },
      "terminal.keys": { kind: "unsupported" },
      "terminal.list.subscribe": { kind: "unsupported" },
      "terminal.recent.read": { kind: "unsupported" },
      "agent.roles.request": { kind: "unsupported" },
      "fleet-agents-request": { kind: "unsupported" },
      "operator.ask.request": { kind: "unsupported" },
      "operator.ask.run": { kind: "unsupported" },
      "operator.ask.output": { kind: "unsupported" },
      "machine.update.run": { kind: "unsupported" },
      "machine.update.check": { kind: "unsupported" },
      "machine.update.output": { kind: "unsupported" },
      "machine.update.subscribe": { kind: "unsupported" },
      "operator.ruling.request": { kind: "unsupported" },
      "director.inbox.request": directorInbox,
      "agent.inbox.request": agentInbox,
      "agent.previous-conversation.request": { kind: "unsupported" },
      "workflow-change.request": { kind: "unsupported" },
      "pull-request-agent.find": { kind: "unsupported" },
      "design-decision.request": { kind: "unsupported" },
      "receipt-check.request": { kind: "unsupported" },
      "pull-request-agent.request": { kind: "unsupported" },
      "agent.command.request": { kind: "unsupported" },
      "agent.message.request": { kind: "unsupported" },
      "agent.compact.request": { kind: "unsupported" },
      "agent.restarts.request": { kind: "unsupported" },
      "lane.copies.request": { kind: "unsupported" },
      "director.startup-asks.request": { kind: "unsupported" },
      "tracked-work.lifted-stops.get": { kind: "unsupported" },
      "director.gateway.request": { kind: "unsupported" },
      "lane-model-settings.request": { kind: "unsupported" },
      "review-model-settings.request": { kind: "unsupported" },
      "gateway.pause.request": { kind: "unsupported" },
      "gateway.move.agents.request": { kind: "unsupported" },
      "director.role.request": { kind: "unsupported" },
      "director.pane-size.request": { kind: "unsupported" },
      "agent.pane-size.set": { kind: "unsupported" },
      "director.crew.request": { kind: "unsupported" },
      "repository.rename.request": { kind: "unsupported" },
      "fleet.health.get": { kind: "unsupported" },
      "tracked-work.page.get": { kind: "unsupported" },
      "tracked-work.summary.get": { kind: "unsupported" },
      "glossary.define": this.glossaryDisposition(),
      "tracked-work.slice.get": { kind: "unsupported" },
      "tracked-work.may-start.get": { kind: "unsupported" },
      "tracked-work.pull-request.merge-check": { kind: "unsupported" },
      "tracked-work.pull-request.get": { kind: "unsupported" },
      "tracked-work.register": { kind: "unsupported" },
      "tracked-work.remove": { kind: "unsupported" },
      "tracked-work.orchestrator.set": { kind: "unsupported" },
      "tracked-work.workflow.set": { kind: "unsupported" },
      "tracked-work.director.request": { kind: "unsupported" },
      "tracked-work.board-setting.request": { kind: "unsupported" },
      "tracked-work.workflow-setting.request": { kind: "unsupported" },
      "fleet.join.answer": { kind: "unsupported" },
      "fleet.machine.name.set": { kind: "unsupported" },
      "transport.drop": { kind: "unsupported" },
      "agent.feed.subscribe": {
        kind: "handler",
        handle: (message, context) => this.subscribeToFeed(message, context),
      },
      "agent.feed.unsubscribe": {
        kind: "handler",
        handle: (message, context) => this.unsubscribeFromFeed(message, context),
      },
      "pane.attach": {
        kind: "handler",
        handle: (message, context) => "operatorTerminalId" in message
          ? this.terminalView?.attach(message, context) : this.beginPaneAttach(message, context),
      },
      "pane.detach": {
        kind: "handler",
        handle: (message, context) => "operatorTerminalId" in message
          ? this.terminalView?.detach(message, context) : this.detachPane(message, context),
      },
      "pane.recent.read": this.paneRecentDisposition(),
      "agent.sessions.list": this.sessionListDisposition(),
      "transcript.read": this.transcriptDisposition(),
      "transcript.item.read": this.transcriptItemDisposition(),
      "pane.resize": this.resizeHandler === undefined
        ? { kind: "unsupported" }
        : {
            kind: "handler",
            handle: (message, context) => "operatorTerminalId" in message
              ? this.terminalView?.resize(message, context) : this.resizePane(message, context),
          },
      "lease.claim": {
        kind: "handler",
        handle: (message, context) => this.claimOrRenewLease(message, context),
      },
      "lease.renew": {
        kind: "handler",
        handle: (message, context) => this.claimOrRenewLease(message, context),
      },
      "lease.release": {
        kind: "handler",
        handle: (message, context) => this.releaseLease(message, context),
      },
      "session.input": this.inputHandler === undefined
        ? { kind: "unsupported" }
        : {
            kind: "handler",
            handle: (message, context) => this.deliverSessionInput(message, context),
          },
      "session.keys": this.inputHandler === undefined
        ? { kind: "unsupported" }
        : {
            kind: "handler",
            handle: (message, context) => this.deliverSessionKeys(message, context),
          },
      "occurrence.keys": this.inputHandler === undefined
        ? { kind: "unsupported" }
        : {
            kind: "handler",
            handle: (message, context) => this.deliverOccurrenceKeys(message, context),
          },
      "session.prompt": this.inputHandler === undefined
        ? { kind: "unsupported" }
        : {
            kind: "handler",
            handle: (message, context, receivedAt) => {
              if (message.sessionCommand === true) return this.deliverSessionCommand(message, context);
              if (this.reportPrompts !== undefined && context.laneNodeId !== undefined
                && message.takeover === true) {
                return this.reportPrompts.submit(message, context, receivedAt);
              }
              return this.deliverSessionInput(message, context);
            },
          },
      "report.status.get": this.reportPrompts === undefined
        ? { kind: "unsupported" }
        : { kind: "handler", handle: (message, context) => this.reportPrompts!.status(message, context) },
      // A spawn creates the pane it targets, so it holds no lease and requires none.
      "agent.spawn": spawn,
      "agent.spawn.managed": spawn,
      "agent.spawn.release": { kind: "handler", handle: (message, context) => this.releaseStartReservation(message, context) },
      "agent.spawn.stuck.list": { kind: "handler", handle: (message, context) => this.sendStuckStarts(message, context) },
      "directory.list": this.directoryListingPort === undefined
        ? { kind: "unsupported" }
        : {
            kind: "handler",
            handle: (message, context) => this.listDirectory(message, context),
          },
      "directory.resolve": this.directoryResolverPort === undefined
        ? { kind: "unsupported" }
        : {
            kind: "handler",
            handle: (message, context) => this.resolveDirectory(message, context),
          },
      "corpus.read": this.corpusReaderPort === undefined
        ? { kind: "unsupported" }
        : {
            kind: "handler",
            handle: (message, context) => this.readCorpus(message, context),
          },
      "corpus.cancel": this.corpusReaderPort === undefined
        ? { kind: "unsupported" }
        : {
            kind: "handler",
            handle: (message, context) => this.cancelCorpus(message, context),
          },
      "corpus.list": this.corpusReaderPort === undefined
        ? { kind: "unsupported" }
        : {
            kind: "handler",
            handle: (message, context) => this.listCorpus(message, context),
          },
      "corpus.prefixes": this.corpusReaderPort === undefined
        ? { kind: "unsupported" }
        : {
            kind: "handler",
            handle: (message, context) => this.listCorpusPrefixes(message, context),
          },
      "corpus.status": this.corpusReaderPort === undefined
        ? { kind: "unsupported" }
        : {
            kind: "handler",
            handle: (message, context) => this.readCorpusStatus(message, context),
          },
      "corpus.publication": this.corpusPublicationDisposition(),
      "corpus.approval": this.corpusApprovalDisposition(),
      "corpus.inbox": this.corpusInboxHandler === undefined
        ? { kind: "unsupported" }
        : { kind: "handler", handle: (message, context) => this.handleCorpusInbox(message, context) },
      "corpus.promote": this.corpusInboxHandler === undefined
        ? { kind: "unsupported" }
        : { kind: "handler", handle: (message, context) => this.handleCorpusInbox(message, context) },
      "corpus.discard": this.corpusInboxHandler === undefined
        ? { kind: "unsupported" }
        : { kind: "handler", handle: (message, context) => this.handleCorpusInbox(message, context) },
      // A kill mutates an existing session, so unlike a spawn it is gated on that session's lease.
      "agent.kill": this.killHandler === undefined
        ? { kind: "unsupported" }
        : {
            kind: "handler",
            handle: (message, context) => this.killAgent(message, context),
          },
      "agent.forget": this.forgetHandler === undefined
        ? { kind: "unsupported" }
        : {
            kind: "handler",
            handle: (message, context) => this.forgetAgent(message, context),
          },
      "agent.rename": this.renameDisposition(),
      "agent.parent.set": this.parentDisposition(),
      "agent.ticket.set": this.ticketDisposition(),
      "agent.restart": this.restartDisposition(),
      "agent.model.restart": this.restartDisposition(),
      "agent.speed.restart": this.restartDisposition(),
      "agent.question.answer": this.answerHandler === undefined
        ? { kind: "unsupported" }
        : {
            kind: "handler",
            handle: (message, context) => this.answerQuestion(message, context),
          },
    };
  }

  private noCorpusDispositions(): Pick<RouterDispositionTable, NoCorpusRequestType | "corpus.cancel"> {
    const refuse = { kind: "handler", handle: (message: { requestId: string }, context: RouterHandlerContext) => this.refuseNoCorpus(message, context) } as const;
    return {
      "corpus.read": refuse,
      "corpus.list": refuse,
      "corpus.prefixes": refuse,
      "corpus.status": refuse,
      "corpus.inbox": refuse,
      "corpus.promote": refuse,
      "corpus.discard": refuse,
      "corpus.publication": refuse,
      // Every read was already answered, so there is never a read in flight to cancel.
      "corpus.cancel": { kind: "handler", handle: () => undefined },
    };
  }

  private refuseNoCorpus(message: { requestId: string }, context: RouterHandlerContext): void {
    if (!this.isLiveConnection(context)) return;
    context.send({ type: "error", requestId: message.requestId, code: "no-corpus", message: NO_CORPUS_CONFIGURED_MESSAGE });
  }

  /**
   * Resolves the identity behind a presented resume token; a token this sidecar cannot place gets
   * a freshly minted identity. The token is the credential, never the ownerId, which every lease
   * frame already carries to every subscriber.
   */
  public resolveIdentity(presentedResumeToken: string | undefined): OwnerIdentity {
    return this.ownerIdentities.resolveIdentity(presentedResumeToken);
  }

  public openConnection(context: RouterHandlerContext): void {
    if (this.closed) {
      throw new Error("Cannot open a connection on a closed router controller");
    }
    let ownerContexts = this.contexts.get(context.ownerId);
    if (ownerContexts === undefined) {
      ownerContexts = new Set<RouterHandlerContext>();
      this.contexts.set(context.ownerId, ownerContexts);
    }
    ownerContexts.add(context);
    if (usesBrowserDisplay(context)) {
      this.resumableBrowserViews.add(context.ownerId);
    }
    this.corpusReadControllers.set(context, new Map());
    this.cancelledCorpusReads.set(context, new Set());
    const traversalOwner = this.corpusReaderPort?.createTraversalOwner?.();
    if (traversalOwner !== undefined) this.corpusTraversalOwners.set(context, traversalOwner);
    this.ownerIdentities.openConnection(context.ownerId);
    const revoked = context.revoked;
    if (revoked?.aborted === true) {
      this.releaseLaneLeases(context);
    } else {
      // One sign-in outlives many page connections, so a closed one stops listening.
      revoked?.addEventListener("abort", () => this.releaseLaneLeases(context), { once: true, signal: this.connectionSignal(context) });
    }
  }

  /**
   * Lane and setup sockets never resume, so dropping their leases on close or revocation
   * fences work that still waits to write.
   */
  private releaseLaneLeases(context: RouterHandlerContext): void {
    this.reportPrompts?.disconnect(context);
    this.connectionAborts.get(context)?.abort();
    try {
      this.leases.disconnect(context.ownerId);
    } catch (error: unknown) {
      this.diagnostics(`lane ${context.ownerId} kept its leases until the resume window: ${String(error)}`);
    }
  }

  /**
   * A browser's leases are held rather than released: a page refresh or a socket redial that
   * presents this owner's resume token inside the window takes them back, and the identity registry
   * runs the release when that window passes with nobody claiming it. Automation and setup holds go at once.
   */
  public closeConnection(context: RouterHandlerContext): void {
    if (isAutomationConnection(context) || context.setupHostCurrent !== undefined) {
      this.releaseLaneLeases(context);
    }
    this.clearCorpusReads(context);
    const traversalOwner = this.corpusTraversalOwners.get(context);
    this.corpusTraversalOwners.delete(context);
    if (traversalOwner !== undefined) {
      void this.corpusReaderPort?.releaseTraversalOwner?.(traversalOwner).catch(this.diagnostics);
    }
    this.releasePaneAttachments(context);
    this.terminalView?.disconnect(context);
    this.removeFeedSubscriptions(context);
    this.killHandler?.connectionClosed(context);
    this.connectionAborts.get(context)?.abort();
    this.connectionAborts.delete(context);
    const ownerContexts = this.contexts.get(context.ownerId);
    if (ownerContexts?.size === 1 && ownerContexts.has(context) && !this.isOperatorBrowserView(context.ownerId)) {
      this.resumableBrowserViews.delete(context.ownerId);
    }
    ownerContexts?.delete(context);
    if (ownerContexts?.size === 0) {
      this.contexts.delete(context.ownerId);
    }
    this.ownerIdentities.closeConnection(context.ownerId);
  }

  /** Aborts when the connection closes, which ends the start watch of any prompt it sent. */
  private connectionSignal(context: RouterHandlerContext): AbortSignal {
    let controller = this.connectionAborts.get(context);
    if (controller === undefined) {
      controller = new AbortController();
      this.connectionAborts.set(context, controller);
    }
    return controller.signal;
  }

  private isLiveConnection(context: RouterHandlerContext): boolean {
    return this.contexts.get(context.ownerId)?.has(context) === true;
  }

  private hasMutationCredential(context: RouterHandlerContext): boolean {
    if (isAutomationConnection(context)) {
      return this.isLiveConnection(context) && isLiveAutomation(context);
    }
    return isLiveOperator(context);
  }

  private matchesSetupTarget(context: RouterHandlerContext, route: SetupRoute): boolean {
    const target = this.setupTargets.get(context);
    if (context.setupHostCurrent?.() !== true || target == null || this.setupTargetMissing.has(context) || this.setupFeedLost.has(context)
      || target.nodeId !== route.nodeId || route.takeover === true) return false;
    const observed = this.feedConsumer.locateOccurrence(target.nodeId, target.occurrenceId);
    if (observed?.paneId !== target.paneId || observed.agentId !== target.agentId) return false;
    if (observed.sessionId !== null && observed.sessionId !== target.sessionId) {
      this.setupTargets.set(context, { ...target, sessionId: observed.sessionId });
    }
    if (route.sessionId !== undefined) {
      if (observed.sessionId === null) {
        if (route.sessionId !== occurrenceLeaseKey(target.nodeId, target.occurrenceId).sessionId) return false;
      } else if (route.sessionId !== observed.sessionId
        || this.feedConsumer.locateSession(target.nodeId, route.sessionId)?.occurrenceId !== target.occurrenceId) return false;
    }
    return (route.occurrenceId === undefined || route.occurrenceId === target.occurrenceId)
      && (route.paneId === undefined || route.paneId === target.paneId)
      && (route.agentId === undefined || route.agentId === target.agentId);
  }

  private requireSetupRoute(requestId: string, context: RouterHandlerContext, route: SetupRoute): boolean {
    const target = this.setupTargets.get(context);
    const sameTarget = context.setupHostCurrent?.() === true && target != null && target.nodeId === route.nodeId
      && route.takeover !== true && (route.occurrenceId === undefined || route.occurrenceId === target.occurrenceId)
      && (route.paneId === undefined || route.paneId === target.paneId)
      && (route.agentId === undefined || route.agentId === target.agentId)
      && (route.sessionId === undefined || route.sessionId === target.sessionId
        || (target.sessionId === null && route.sessionId === occurrenceLeaseKey(target.nodeId, target.occurrenceId).sessionId));
    const status = this.feedConsumer.getFeedStatuses().find((entry) => entry.nodeId === route.nodeId)?.message.status;
    if (sameTarget && this.setupTargetMissing.has(context) && this.isLiveConnection(context)) {
      context.send({ type: "error", requestId, code: "not-found", message: this.setupTargetMissing.get(context)! });
      return false;
    }
    if (sameTarget && (status === "feed-unavailable" || this.setupFeedLost.has(context)) && this.isLiveConnection(context)) {
      const message = status === "feed-available" && this.feedConsumer.rosterGenerationFor(route.nodeId) !== undefined
        ? "The check's agent could not be identified after the reconnect." : "Machine is not connected.";
      context.send({ type: "error", requestId, code: "feed-unavailable", message });
      return false;
    }
    return this.requireCurrent(requestId, context, this.mayUseLease(context, route));
  }

  private requireLeaseRoute(requestId: string, context: RouterHandlerContext, route: SetupRoute): boolean {
    return context.setupHostCurrent === undefined
      ? this.requireCurrent(requestId, context, this.mayUseLease(context, route))
      : this.requireSetupRoute(requestId, context, route);
  }

  private mayUseLease(context: RouterHandlerContext, route: SetupRoute): boolean {
    return context.setupHostCurrent === undefined ? this.hasMutationCredential(context)
      : this.isLiveConnection(context) && this.matchesSetupTarget(context, route);
  }

  private requireCurrent(requestId: string, context: RouterHandlerContext, current: boolean): boolean {
    if (!this.isLiveConnection(context)) return false;
    if (current) return true;
    context.send(operatorRequired(requestId));
    return false;
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const attachment of [...this.paneAttachments.values()]) {
      this.releasePaneAttachment(attachment, "host closing");
    }
    for (const subscribedContext of [...this.feedSubscriptions.keys()]) {
      this.removeFeedSubscriptions(subscribedContext);
    }
    this.killHandler?.close();
    this.reportPrompts?.close();
    this.removeLeaseListener();
    this.removeOccurrenceFeedListener();
    this.removeRosterCompleteListener();
    this.occurrenceLeaseLifecycle.close();
    this.ownerIdentities.close();
    this.resumableBrowserViews.clear();
    for (const traversalOwner of this.corpusTraversalOwners.values()) {
      void this.corpusReaderPort?.releaseTraversalOwner?.(traversalOwner).catch(this.diagnostics);
    }
    this.corpusTraversalOwners.clear();
    for (const context of this.corpusReadControllers.keys()) this.clearCorpusReads(context);
    void this.corpusReaderPort?.close?.().catch(this.diagnostics);
    this.contexts.clear();
  }

  private subscribeToFeed(
    message: AgentFeedSubscribeMessage,
    context: RouterHandlerContext,
  ): void {
    let subscriptions = this.feedSubscriptions.get(context);
    if (subscriptions === undefined) {
      subscriptions = new Map();
      this.feedSubscriptions.set(context, subscriptions);
    }
    subscriptions.get(message.requestId)?.();
    // Before the roster, not after it: subscribing delivers every agent record synchronously, and
    // a screen that meets an agent before its lease renders it unowned and offers a claim control
    // to the tab that already holds it.
    this.replayHeldLeases(context);
    const view = this.#terminals?.feedView(context, (frame) => context.send(frame));
    const subscription = this.feedConsumer.subscribe(({ message, nodeId }) => {
      if (view === undefined) context.send({ ...message, nodeId });
      else view.deliver(nodeId, message);
    }, { browserDisplay: usesBrowserDisplay(context) });
    subscriptions.set(message.requestId, () => {
      view?.close();
      subscription();
    });
  }

  /**
   * A lease frame is only ever sent as it happens, so a page that arrives after one was granted
   * has no way to learn who holds it. The subscription therefore opens with the current holder of
   * every held lease, which is what lets a refreshed page read its own leases as still its own.
   */
  private replayHeldLeases(context: RouterHandlerContext): void {
    for (const heldLease of this.leases.heldLeases()) {
      try {
        if (this.hidesLeaseFrom(context, this.#terminals?.hidesLease(heldLease.key) === true)) continue;
        context.send({
          ...leaseResultForWire(
            heldLease.wireMessage,
            occurrenceIdFromLeaseKey(heldLease.key),
          ),
          nodeId: heldLease.key.nodeId,
        });
      } catch (error: unknown) {
        this.diagnostics(error);
      }
    }
  }

  private unsubscribeFromFeed(
    message: AgentFeedUnsubscribeMessage,
    context: RouterHandlerContext,
  ): void {
    const subscriptions = this.feedSubscriptions.get(context);
    subscriptions?.get(message.requestId)?.();
    subscriptions?.delete(message.requestId);
    if (subscriptions?.size === 0) {
      this.feedSubscriptions.delete(context);
    }
  }

  private beginPaneAttach(message: Extract<PaneAttachMessage, { nodeId: string }>, context: RouterHandlerContext): void {
    if (!this.isLiveConnection(context)) {
      return;
    }
    if ("occurrenceId" in message) {
      const occurrence = this.feedConsumer.locateOccurrence(message.nodeId, message.occurrenceId);
      if (occurrence === undefined || occurrence.paneId !== message.paneId) {
        sendPaneError(
          context,
          message.requestId,
          "not-found",
          `Occurrence ${message.occurrenceId} is not present in pane ${message.paneId}`,
        );
        return;
      }
      if (occurrence.sessionId !== null) {
        sendPaneError(
          context,
          message.requestId,
          "not-found",
          `Occurrence ${message.occurrenceId} now has session route /agents/${occurrence.sessionId}`,
        );
        return;
      }
    }
    const addressKey = "sessionId" in message
      ? message.sessionId
      : occurrenceLeaseKey(message.nodeId, message.occurrenceId).sessionId;
    const target: PaneSourceTarget = {
      nodeId: message.nodeId,
      sessionId: addressKey,
      paneId: message.paneId,
    };
    const key = this.paneAttachmentKey(context, target);
    const paneAttachOptions = this.paneAttachOptions;
    if (paneAttachOptions === undefined) {
      sendPaneError(
        context,
        message.requestId,
        "internal",
        "The sidecar could not process the message.",
      );
      return;
    }
    const openResult = this.paneSources.open(target, paneAttachOptions.maxFrameRingBytes);
    if (openResult.kind === "not-implemented") {
      sendPaneError(
        context,
        message.requestId,
        "not-implemented",
        "Message type is not implemented: pane.attach",
        "type",
      );
      return;
    }
    if (openResult.kind === "unavailable") {
      sendPaneError(context, message.requestId, "not-found", openResult.reason);
      return;
    }
    const predecessor = this.paneAttachments.get(key);
    const abortController = new AbortController();
    // Its end is logged before the new stream says it was attached again.
    predecessor?.log.end("replaced by a new attach");
    const attachment: PaneAttachment = {
      key,
      context,
      requestId: message.requestId,
      geometry: message.geometry,
      target,
      wireAddress: "sessionId" in message
        ? { sessionId: message.sessionId }
        : { occurrenceId: message.occurrenceId },
      source: openResult.source,
      abortController,
      released: false,
      acknowledgementSent: false,
      log: this.openPaneStreamLog(context, target.nodeId, target.paneId),
    };
    this.paneAttachments.set(key, attachment);
    // attachPane joins the shared feed before its first await, so releasing the predecessor after
    // it leaves the observation open and a new geometry goes out as a resize, not a close and open.
    void this.completePaneAttach(attachment, openResult.ring);
    this.releasePaneAttachment(predecessor, "replaced by a new attach");
  }

  private detachPane(message: Extract<PaneDetachMessage, { nodeId: string }>, context: RouterHandlerContext): void {
    if (!this.isLiveConnection(context)) {
      return;
    }
    const addressKey = "sessionId" in message
      ? message.sessionId
      : occurrenceLeaseKey(message.nodeId, message.occurrenceId).sessionId;
    const target: PaneSourceTarget = {
      nodeId: message.nodeId,
      sessionId: addressKey,
      paneId: message.paneId,
    };
    const key = this.paneAttachmentKey(context, target);
    const attachment = this.paneAttachments.get(key);
    if (attachment === undefined) {
      sendPaneError(
        context,
        message.requestId,
        "not-found",
        `No pane attachment found for requestId ${message.requestId}`,
      );
      return;
    }
    this.releasePaneAttachment(attachment, "detached");
    context.send({
      type: "pane.detached",
      requestId: message.requestId,
      ...("sessionId" in message
        ? { sessionId: message.sessionId }
        : { occurrenceId: message.occurrenceId }),
      paneId: message.paneId,
    });
  }

  private async completePaneAttach(
    attachment: PaneAttachment,
    ring: PaneFrameRing,
  ): Promise<void> {
    const paneAttachOptions = this.paneAttachOptions;
    if (paneAttachOptions === undefined) {
      this.releasePaneAttachment(attachment, "streams unavailable");
      return;
    }
    const client: PaneAttachClient = {
      send: (message) => this.sendPaneStreamMessage(attachment, message),
      close: (reason) => this.closePaneAttachment(attachment, reason),
    };
    try {
      await attachPane(attachment.source, ring, client, {
        paneId: attachment.target.paneId,
        requestId: attachment.requestId,
        ...(attachment.geometry === undefined ? {} : { geometry: attachment.geometry }),
        maxQueueBytes: paneAttachOptions.maxQueueBytes,
        stalledSendTimeoutMs: paneAttachOptions.stalledSendTimeoutMs,
        rebaselineTimeoutMs: paneAttachOptions.rebaselineTimeoutMs,
        signal: attachment.abortController.signal,
        onFailure: (error) => this.failPaneAttachment(attachment, error),
      });
    } catch (error: unknown) {
      if (error instanceof PaneAttachCancelledError) {
        return;
      }
      this.failPaneAttachment(attachment, error);
    }
  }

  private sendPaneStreamMessage(
    attachment: PaneAttachment,
    message: PaneStreamMessage,
  ): Promise<void> {
    if (attachment.released) {
      return Promise.resolve();
    }
    if (message.type === "pane.snapshot" && !attachment.acknowledgementSent) {
      attachment.acknowledgementSent = true;
      return attachment.context.sendWithCompletion({
        type: "pane.attached",
        requestId: attachment.requestId,
        ...attachment.wireAddress,
        paneId: attachment.target.paneId,
        epoch: message.epoch,
        sequence: message.sequence,
      }).then(() => {
        if (attachment.released) {
          return;
        }
        return attachment.context.sendWithCompletion(message).then(() => attachment.log.sent());
      });
    }
    const sending = attachment.context.sendWithCompletion(message);
    if (message.type === "pane.resync-required") {
      attachment.log.end(`resync required: ${message.reason}`);
      return sending;
    }
    return sending.then(() => attachment.log.sent());
  }

  private closePaneAttachment(attachment: PaneAttachment, reason: string): void {
    if (attachment.released) {
      return;
    }
    this.releasePaneAttachment(attachment, "connection terminated");
    attachment.context.terminate(reason);
  }

  private failPaneAttachment(attachment: PaneAttachment, error: unknown): void {
    this.diagnostics(error);
    if (attachment.released) {
      return;
    }
    this.releasePaneAttachment(attachment, "stream failed");
    // A stream that died is the client's to reattach, and a streaming attachment already hears
    // exactly that. Answering a waiting one "internal" said the sidecar broke instead (CAI-1893).
    if (isRecoverableStreamFailure(error)) {
      sendPaneError(
        attachment.context,
        attachment.requestId,
        "resync-required",
        "The pane stream reset before the attach completed. Attach again.",
      );
      return;
    }
    sendPaneError(
      attachment.context,
      attachment.requestId,
      "internal",
      "The sidecar could not process the message.",
    );
  }

  private releasePaneAttachment(attachment: PaneAttachment | undefined, reason: string): void {
    if (attachment === undefined || attachment.released) {
      return;
    }
    attachment.released = true;
    attachment.log.end(reason);
    if (this.paneAttachments.get(attachment.key) === attachment) {
      this.paneAttachments.delete(attachment.key);
    }
    attachment.abortController.abort();
  }

  /** Per connection, not per owner: two tabs of one owner each keep their own stream. */
  private paneAttachmentKey(context: RouterHandlerContext, target: PaneSourceTarget): string {
    let connectionKey = this.connectionKeys.get(context);
    if (connectionKey === undefined) {
      this.nextConnectionKey += 1;
      connectionKey = this.nextConnectionKey;
      this.connectionKeys.set(context, connectionKey);
    }
    return JSON.stringify([connectionKey, target.nodeId, target.sessionId, target.paneId]);
  }

  private releasePaneAttachments(context: RouterHandlerContext): void {
    for (const attachment of [...this.paneAttachments.values()]) {
      if (attachment.context === context) {
        this.releasePaneAttachment(attachment, "page disconnected");
      }
    }
  }

  private leaseRequestAllowed(message: LeaseClaimMessage | LeaseRenewMessage | LeaseReleaseMessage, context: RouterHandlerContext): boolean {
    if (!this.requireLeaseRoute(message.requestId, context, message)) return false;
    const scopedConnection = context.setupHostCurrent !== undefined || isAutomationConnection(context);
    if (!scopedConnection && context.peerCapabilities.includes(LEASE_RENEW_CAPABILITY)) return true;
    if (message.type !== "lease.renew" && scopedConnection) return true;
    if (message.type === "lease.claim") {
      if (context.browserSocket !== true && context.operatorAccess === undefined) return true;
      context.send({ type: "lease.rejected", requestId: message.requestId, nodeId: message.nodeId,
        ...("sessionId" in message ? { sessionId: message.sessionId } : { occurrenceId: message.occurrenceId }),
        reason: "no-lease" });
      return false;
    }
    context.send({ type: "error", requestId: message.requestId, code: "unknown-message-type", message: "Reload Cairn to manage the lease" });
    return false;
  }

  private claimOrRenewLease(message: LeaseClaimMessage | LeaseRenewMessage, context: RouterHandlerContext): void {
    if (!this.leaseRequestAllowed(message, context)) return;
    const key = "sessionId" in message
      ? { nodeId: message.nodeId, sessionId: message.sessionId }
      : occurrenceLeaseKey(message.nodeId, message.occurrenceId);
    const refused = this.occurrenceLeaseLifecycle.refusesClaim(key);
    const result = refused
      ? leaseRejectedSchema.parse({
          type: "lease.rejected",
          requestId: message.requestId,
          sessionId: key.sessionId,
          reason: "no-lease",
        })
      : message.type === "lease.renew"
        ? this.leases.renew(key, context.ownerId, message.epoch, message.requestId)
        : this.claimLease(key, message.requestId, context);
    context.send({
      ...leaseResultForWire(result, occurrenceIdFromLeaseKey(key)),
      nodeId: message.nodeId,
    });
  }

  private claimLease(key: LeaseKey, requestId: string, context: RouterHandlerContext, takeover = false): LeaseClaimResult {
    // Claim emits synchronously, so the broadcast can skip the socket that gets the direct reply.
    const previousContext = this.claimingContext;
    this.claimingContext = context;
    try {
      return this.leases.claim(key, context.ownerId, requestId, { takeover, refresh: false });
    } finally {
      this.claimingContext = previousContext;
    }
  }

  private resizePane(
    message: Extract<PaneResizeMessage, { nodeId: string }>,
    context: RouterHandlerContext,
  ): void {
    const current = () => this.hasMutationCredential(context);
    if (!this.requireCurrent(message.requestId, context, current())) return;
    // The reconciler answers later, when an attempt settles; by then the page may have gone.
    const reply = (settled: ServerMessage): void => {
      if (this.isLiveConnection(context)) {
        context.send(settled);
      }
    };
    let response: ServerMessage | undefined;
    try {
      response = this.resizeHandler!.handle(message, context.ownerId, reply, current);
    } catch (error: unknown) {
      if (!this.isLiveConnection(context)) {
        return;
      }
      sendPaneError(
        context,
        message.requestId,
        "internal",
        error instanceof Error ? error.message : String(error),
      );
      return;
    }
    if (response === undefined || !this.isLiveConnection(context)) {
      return;
    }
    context.send(response);
  }

  /**
   * The operator's input takes control in its own queued turn: a sender that does not hold the
   * agent becomes the holder at the next epoch, both holders are logged, and the input is
   * delivered at the holder's epoch. A key that cannot be held refuses the input.
   */
  private takeoverStep(
    message: Readonly<{ requestId: string; takeover?: boolean | undefined }>,
    key: LeaseKey,
    context: RouterHandlerContext,
    onBrowserViewTakeover?: (epoch: number) => void,
  ): TakeoverStep | undefined {
    if (message.takeover !== true) {
      return undefined;
    }
    return () => this.claimForTakeover(message.requestId, key, context, onBrowserViewTakeover);
  }

  private claimForTakeover(
    requestId: string,
    key: LeaseKey,
    context: RouterHandlerContext,
    onBrowserViewTakeover?: (epoch: number) => void,
  ): Readonly<{ epoch: number }> | ErrorMessage {
    if (!this.hasMutationCredential(context)) return operatorRequired(requestId);
    const holder = this.leases.heldLeases().find((held) => held.key.nodeId === key.nodeId && held.key.sessionId === key.sessionId);
    if (holder?.ownerId === context.ownerId) {
      return { epoch: holder.epoch };
    }
    const automation = isAutomationConnection(context);
    const browserViewTakeover = holder !== undefined && onBrowserViewTakeover !== undefined
      && this.isOperatorBrowserView(holder.ownerId);
    if (holder !== undefined && automation && !browserViewTakeover) {
      // Automation can displace only an operator browser view, and only for a service prompt.
      return { type: "error", requestId, code: "no-lease", message: this.heldLeaseMessage(holder.ownerId) };
    }
    const result = this.occurrenceLeaseLifecycle.refusesClaim(key)
      ? undefined
      : this.claimLease(key, requestId, context, !automation || browserViewTakeover);
    if (result?.type !== "lease.granted") {
      return {
        type: "error",
        requestId,
        code: "no-lease",
        message: `Session ${key.sessionId} on node ${key.nodeId} cannot be held`,
      };
    }
    if (browserViewTakeover) onBrowserViewTakeover(result.epoch);
    this.diagnostics(
      `lease takeover on ${key.nodeId} ${key.sessionId}: ${holder?.ownerId ?? "nobody"} at epoch `
        + `${String(holder?.epoch ?? 0)} to ${result.ownerId} at epoch ${String(result.epoch)}`,
    );
    if (this.isLiveConnection(context)) {
      context.send({ ...leaseResultForWire(result, occurrenceIdFromLeaseKey(key)), nodeId: key.nodeId });
    }
    return { epoch: result.epoch };
  }

  /** The operator's click takes control as their typing does; an agent program's takes it from nobody. */
  private clickTakeover(requestId: string, context: RouterHandlerContext): LeaseTakeover | undefined {
    return isAutomationConnection(context) ? undefined : (key) => this.claimForTakeover(requestId, key, context);
  }

  #terminals: RouterTerminalProtection | undefined;

  public useTerminalProtection(terminals: RouterTerminalProtection): void {
    this.#terminals = terminals;
  }

  private hidesLeaseFrom(context: RouterHandlerContext, hidden: boolean): boolean {
    return hidden && !isLiveOperator(context);
  }

  public holdsLiveOperator(ownerId: string): boolean {
    return [...(this.contexts.get(ownerId) ?? [])].some(isLiveOperator);
  }

  /** True when a browser connection owns this lease owner id, so the holder is an operator's web view. */
  public ownsBrowserView(ownerId: string): boolean {
    return [...(this.contexts.get(ownerId) ?? [])].some((context) => context.browserSocket === true);
  }

  private isOperatorBrowserView(ownerId: string): boolean {
    const contexts = this.contexts.get(ownerId);
    if (contexts === undefined) return this.resumableBrowserViews.has(ownerId);
    return this.ownsBrowserView(ownerId)
      && ![...contexts].some((context) => isAutomationConnection(context) || context.setupHostCurrent !== undefined);
  }

  private heldLeaseMessage(ownerId: string): string {
    const holder = this.contexts.get(ownerId)?.values().next().value;
    if (holder?.laneNodeId !== undefined) return `Session held by a lane on ${holder.laneNodeId}`;
    if (holder?.automationExpiresAt !== undefined) return "Session held by a service connection";
    if (holder?.browserSocket !== true) return "Session held by another connection";
    return holder.operatorAccess !== undefined
      ? "Open or restarting in Cairn Web. Retry a minute after that ends."
      : "Session held by a browser";
  }

  private async deliverSessionCommand(message: SessionPromptMessage, context: RouterHandlerContext): Promise<void> {
    const current = () => this.isLiveConnection(context) && isLiveOperator(context) && !isAutomationConnection(context);
    const { requestId, nodeId, sessionId, occurrenceId, prompt } = message;
    if (!this.requireCurrent(requestId, context, current())) return;
    const refuse = (code: ErrorMessage["code"], text: string) => context.send({ type: "error", requestId, code, message: text });
    if (occurrenceId === undefined || message.attachments !== undefined || message.senderRef !== undefined
      || message.expectsReply !== undefined || message.delivery !== undefined || !isSessionCommandText(prompt)) {
      refuse("validation-failed", "Send one slash command without images");
      return;
    }
    if (this.sessionCommandRecords === undefined) { refuse("validation-failed", "Not supported"); return; }
    try {
      const recorded = this.sessionCommandRecords.beginAgentCommand({ requestId: `web:${requestId}`, nodeId, occurrenceId, command: "session-command",
        caller: { nodeId, paneId: context.ownerId, sender: { kind: "operator", via: "web" } } });
      if (recorded !== "new") { refuse("delivery-unconfirmed", "Command delivery unknown"); return; }
    } catch (error: unknown) {
      this.diagnostics(error);
      refuse("internal", "Could not record command");
      return;
    }
    const locate = () => {
      const occurrence = this.feedConsumer.locateOccurrence(nodeId, occurrenceId);
      return occurrence === undefined ? undefined : this.feedConsumer.lookupKillTarget(nodeId, occurrence.agentId);
    };
    const target = locate();
    if (target?.occurrenceId !== occurrenceId || target.sessionId !== sessionId || target.terminalId === undefined) {
      refuse("not-found", "Agent session changed");
      return;
    }
    const model = modelSwitchTarget(prompt);
    const kind = supportedAgentKindFor(target.agentKind);
    // Codex takes no other session command: only its model menu is verified.
    const supported = model === undefined ? kind === "claude" : kind !== undefined && MODEL_SWITCH_WAYS[kind] === "menu";
    if (!supported) {
      refuse("validation-failed", "Not supported");
      return;
    }
    const canDispatch = () => {
      const active = locate();
      return active?.occurrenceId === occurrenceId && active.paneId === target.paneId
        && active.terminalId === target.terminalId && active.sessionId === sessionId;
    };
    // A closed page drops its reply, but the agent queue still waits for the machine.
    const reply = await this.inputHandler!.handleClientMessage(message, context.ownerId, undefined, undefined,
      undefined, "operator", this.takeoverStep(message, { nodeId, sessionId }, context), undefined, undefined,
      { current, canDispatch, expectedTerminalId: target.terminalId, receiptOnly: true, idleEmpty: { claudeSessionId: sessionId, sessionCommand: true } });
    if (this.isLiveConnection(context)) context.send(reply);
  }

  private async deliverSessionInput(
    message: SessionInputMessage | SessionPromptMessage,
    context: RouterHandlerContext,
  ): Promise<void> {
    const current = () => message.type === "session.prompt" && message.occurrenceId !== undefined
      ? this.mayUseLease(context, message) : this.hasMutationCredential(context);
    if (!this.requireCurrent(message.requestId, context, current())) return;
    const key = { nodeId: message.nodeId, sessionId: message.sessionId };
    let browserViewGrant: { ownerId: string; epoch: number } | undefined;
    let onBrowserViewTakeover: ((epoch: number) => void) | undefined;
    if (message.type === "session.prompt") {
      const closed = this.reportPrompts?.closedTarget(message);
      if (closed !== undefined) { context.send(closed); return; }
      if (message.takeover === true && context.laneNodeId === undefined && isLiveAutomation(context)) {
        onBrowserViewTakeover = (epoch) => { browserViewGrant = { ownerId: context.ownerId, epoch }; };
      }
    }
    let response: ServerMessage;
    let initialResponseSent = false;
    let bufferedLateAccepted: ServerMessage | undefined;
    const sendLateAccepted = (accepted: ServerMessage): void => {
      if (!this.isLiveConnection(context)) {
        return;
      }
      if (initialResponseSent) {
        context.send(accepted);
      } else {
        bufferedLateAccepted = accepted;
      }
    };
    try {
      let sender: PromptSender | undefined;
      if (message.type === "session.prompt" && this.resolvePromptSender !== undefined) {
        try {
          sender = this.resolvePromptSender(message, context);
        } catch (error: unknown) {
          this.diagnostics(error);
        }
      }
      response = await this.inputHandler!.handleClientMessage(
        message,
        context.ownerId,
        message.type === "session.prompt" ? sendLateAccepted : undefined,
        (delivered) => {
          if (this.isLiveConnection(context)) {
            context.send(delivered);
          }
        },
        this.connectionSignal(context),
        context.inputOrigin,
        this.takeoverStep(message, key, context, onBrowserViewTakeover),
        undefined, undefined, { current, ...(sender === undefined ? {} : { sender }) },
      );
    } catch (error: unknown) {
      if (!this.isLiveConnection(context)) {
        return;
      }
      throw error;
    } finally {
      if (browserViewGrant !== undefined) {
        this.leases.release(key, browserViewGrant.ownerId, browserViewGrant.epoch, message.requestId);
      }
    }
    if (!this.isLiveConnection(context)) {
      return;
    }
    context.send(response);
    initialResponseSent = true;
    if (bufferedLateAccepted !== undefined) {
      context.send(bufferedLateAccepted);
    }
  }

  private async deliverSessionKeys(
    message: SessionKeysMessage,
    context: RouterHandlerContext,
  ): Promise<void> {
    const current = () => this.hasMutationCredential(context);
    if (!this.requireCurrent(message.requestId, context, current())) return;
    let response: ServerMessage;
    try {
      response = await this.inputHandler!.deliverKeys(
        message,
        context.ownerId,
        context.inputOrigin,
        this.takeoverStep(message, { nodeId: message.nodeId, sessionId: message.sessionId }, context),
        current,
      );
    } catch (error: unknown) {
      if (!this.isLiveConnection(context)) {
        return;
      }
      throw error;
    }
    if (!this.isLiveConnection(context)) {
      return;
    }
    context.send(response);
  }

  private async deliverOccurrenceKeys(
    message: OccurrenceKeysMessage,
    context: RouterHandlerContext,
  ): Promise<void> {
    const current = () => this.mayUseLease(context, message);
    if (!this.requireCurrent(message.requestId, context, current())) return;
    let initialResponseSent = false;
    let bufferedLatePending: ServerMessage | undefined;
    const response = await this.inputHandler!.deliverOccurrenceKeys(
      message,
      context.ownerId,
      (delivered) => {
        if (this.isLiveConnection(context)) {
          context.send(delivered);
        }
      },
      this.connectionSignal(context),
      (latePending) => {
        if (!this.isLiveConnection(context)) {
          return;
        }
        if (initialResponseSent) {
          context.send(latePending);
        } else {
          bufferedLatePending = latePending;
        }
      },
      context.inputOrigin,
      this.takeoverStep(message, occurrenceLeaseKey(message.nodeId, message.occurrenceId), context),
      undefined, current,
    );
    if (!this.isLiveConnection(context)) {
      return;
    }
    context.send(response);
    initialResponseSent = true;
    if (bufferedLatePending !== undefined) {
      context.send(bufferedLatePending);
    }
  }

  private async spawnAgent(
    message: AgentSpawnMessage | AgentSpawnManagedMessage,
    context: RouterHandlerContext,
  ): Promise<void> {
    if (!this.isLiveConnection(context)) {
      return;
    }
    const web = isWebSpawnConnection(context);
    const correlation = { requestId: spawnLogRequestId(message.requestId), connectionId: context.connectionId };
    const nodeId = message.type === "agent.spawn" ? message.nodeId
      : message.placement.mode === "explicit" ? message.placement.nodeId : message.placement.confirmation?.nodeId;
    if (web) logWebSpawn(this.diagnostics, "request", {
      ...correlation,
      ...spawnLogTarget(nodeId, message.kind, message.name),
    });
    let outcome = "internal";
    let refusal: ErrorMessage["code"] | undefined;
    let response: ServerMessage;
    try {
      response = await this.spawnResponse(message, context, web ? code => { refusal = code; } : undefined);
      outcome = refusal ?? webSpawnOutcome(response);
    } finally {
      if (web) logWebSpawn(this.diagnostics, "outcome", { ...correlation, outcome });
    }
    this.sendSpawnReply(context, message.requestId, response);
  }

  private async spawnResponse(
    message: AgentSpawnMessage | AgentSpawnManagedMessage,
    context: RouterHandlerContext,
    onRefusal?: (code: ErrorMessage["code"]) => void,
  ): Promise<ServerMessage> {
    const setup = message.type === "agent.spawn" && message.setupCheck === true;
    // Kept out of the message from here on: a named ticket must not change the start's digest or who may make it.
    const { ticket, ...start } = message;
    if (setup && (context.setupHostCurrent?.() !== true || !isSetupSpawn(message) || this.setupTargets.has(context))) {
      return { type: "error", requestId: message.requestId, code: "unauthorized", message: "Setup requires the authenticated host" };
    }
    if (!setup && !this.hasMutationCredential(context)) return operatorRequired(message.requestId);
    const unclosable = unclosableOneShot(message);
    if (unclosable !== undefined) return unclosable;
    const { refusal, role: chosenRole } = this.chosenRole(message, context, setup);
    if (refusal !== undefined) return refusal;
    if (setup) this.setupTargets.set(context, null);
    const profileException = spawnProfileException(start, setup);
    const read = profileException === undefined ? this.readSpawnProfile : undefined;
    const principal = setup ? `setup:${context.ownerId}` : this.spawnPrincipal(context);
    const requester: SpawnRequester = {
      ownerId: context.ownerId,
      source: startSource(context, setup, ticket),
      ...(principal === undefined ? {} : { admissionOwner: principal }),
      ...(message.oneShot === true ? { oneShot: true } : {}),
      ...orchestratorRequest(chosenRole),
      ...this.spawnTicket(message),
      ...(profileException === undefined ? {} : { profileException }),
      ...(isAutomationConnection(context) ? { fromLane: true as const } : {}),
      ...(!setup && !isAutomationConnection(context) && isLiveOperator(context) ? { operator: true as const } : {}),
      ...(read === undefined ? { profile: null } : { readApprovedProfile: (signal?: AbortSignal) => read(signal === undefined ? this.connectionSignal(context) : AbortSignal.any([signal, this.connectionSignal(context)])) }),
      isCurrent: () => setup
        ? this.isLiveConnection(context) && context.setupHostCurrent?.() === true
        : this.isLiveConnection(context) && this.hasMutationCredential(context),
      signal: this.spawnSignal(context),
    };
    const progress: Parameters<SpawnHandler["handleClientMessage"]>[2] = (delivered) =>
      this.sendSpawnReply(context, message.requestId, delivered);
    const response = start.type === "agent.spawn.managed"
      ? await this.spawnHandler!.handleManagedMessage(start, requester, progress, undefined, principal !== undefined, onRefusal)
      : await this.spawnHandler!.handleClientMessage(legacySpawnReservation(start, context), requester, progress);
    if (setup && response.type === "agent.spawned") this.setupTargets.set(context, response);
    return chosenRole?.answered(response) ?? response;
  }

  private spawnSignal(context: RouterHandlerContext): AbortSignal {
    const connection = this.connectionSignal(context);
    return context.revoked === undefined ? connection : AbortSignal.any([connection, context.revoked]);
  }

  /** The role to save for a start that asks to be an orchestrator, or why it may not. */
  private chosenRole(message: AgentSpawnMessage | AgentSpawnManagedMessage, context: RouterHandlerContext,
    setup: boolean): Readonly<{ refusal?: ErrorMessage | undefined; role?: ReturnType<typeof operatorStartRole> | undefined }> {
    if (message.orchestrator !== true) return {};
    const refusal = orchestratorOrigin(message, context, setup);
    return refusal === undefined ? { role: this.startRole?.() } : { refusal };
  }

  private sendSpawnReply(context: RouterHandlerContext, requestId: string, reply: ServerMessage): void {
    if (this.isLiveConnection(context)) context.send("requestId" in reply ? { ...reply, requestId } : reply);
  }

  private spawnTicket({ ticket: named, resumeSessionId }: AgentSpawnMessage | AgentSpawnManagedMessage): Pick<SpawnRequester, "ticket" | "ticketRefusal"> {
    const ticket = laneTicket(named);
    if (ticket === undefined) return {};
    const lacksTeam = this.lacksTeam;
    if (lacksTeam === undefined) return { ticket };
    return { ticket, ticketRefusal: () => ticketTeamRefusal(ticket, resumeSessionId, lacksTeam) };
  }

  private spawnPrincipal(context: RouterHandlerContext): string | undefined {
    if (isLiveAutomation(context)) {
      if (context.laneNodeId === undefined) return "automation:access-service";
      return context.laneAskOwner === undefined ? undefined : `automation:machine:${context.laneAskOwner}`;
    }
    return isLiveOperator(context) ? `browser:${context.operatorAccess?.email ?? "operator"}` : undefined;
  }

  // Like attach, a read of recent rows needs no lease.
  private paneRecentDisposition(): RouterDispositionTable["pane.recent.read"] {
    return this.paneRecentReader === undefined
      ? { kind: "unsupported" }
      : { kind: "handler", handle: (message, context) => this.readPaneRecent(message, context) };
  }

  private async readPaneRecent(
    message: PaneRecentReadMessage,
    context: RouterHandlerContext,
  ): Promise<void> {
    if (!(context.setupHostCurrent === undefined
      ? this.requireCurrent(message.requestId, context, true)
      : this.requireSetupRoute(message.requestId, context, message))) return;
    if (!this.isLiveConnection(context) || this.paneRecentReader === undefined) {
      return;
    }
    const response = await this.paneRecentReader.read(message);
    if (context.setupHostCurrent === undefined ? this.requireCurrent(message.requestId, context, true)
      : this.requireSetupRoute(message.requestId, context, message)) context.send(response);
  }

  // A list of past conversations reads session stores and needs no lease.
  private sessionListDisposition(): RouterDispositionTable["agent.sessions.list"] {
    return this.sessionListReader === undefined
      ? { kind: "unsupported" }
      : { kind: "handler", handle: (message, context) => this.listSessions(message, context) };
  }

  private listSessions(message: AgentSessionsListMessage, context: RouterHandlerContext): void {
    if (!this.isLiveConnection(context) || this.sessionListReader === undefined) {
      return;
    }
    // Not awaited: a stalled CLI must not hold this connection's input for the list's whole deadline.
    void this.sessionListReader.list(message).then((response) => {
      if (this.isLiveConnection(context)) context.send(response);
    }).catch((error: unknown) => {
      this.diagnostics(error);
      if (this.isLiveConnection(context)) {
        context.send({ type: "error", requestId: message.requestId, code: "internal", message: "Past conversations could not be listed" });
      }
    });
  }

  // Like the recent read, a transcript read needs no lease.
  private transcriptDisposition(): RouterDispositionTable["transcript.read"] {
    return this.transcriptReader === undefined
      ? { kind: "unsupported" }
      : { kind: "handler", handle: (message, context) => this.readTranscript(message, context) };
  }

  // Not awaited: the chat polls every second, and a slow machine must not hold this connection's
  // input behind a read. The reader records the too-soon floor before its first await.
  private readTranscript(message: TranscriptReadMessage, context: RouterHandlerContext): void {
    const current = () => context.setupHostCurrent === undefined
      ? this.requireCurrent(message.requestId, context, true)
      : this.requireSetupRoute(message.requestId, context, message);
    if (!current()) return;
    if (!this.isLiveConnection(context) || this.transcriptReader === undefined) {
      return;
    }
    void this.transcriptReader.read(message, context).then((response) => {
      if (current()) context.send(response);
    }).catch(this.diagnostics);
  }

  private glossaryDisposition(): RouterDispositionTable["glossary.define"] {
    return this.glossary === undefined
      ? { kind: "unsupported" }
      : { kind: "handler", handle: (message, context) => this.defineGlossaryTerm(message, context) };
  }

  // Not awaited, like the transcript read: a model call takes seconds and must not block this connection's input.
  private defineGlossaryTerm(message: GlossaryDefineMessage, context: RouterHandlerContext): void {
    const glossary = this.glossary;
    if (glossary === undefined || !this.requireCurrent(message.requestId, context, isLiveOperator(context))) return;
    void glossary.define(message).then((reply) => {
      if (this.requireCurrent(message.requestId, context, isLiveOperator(context))) context.send(reply);
    }).catch(this.diagnostics);
  }

  private transcriptItemDisposition(): RouterDispositionTable["transcript.item.read"] {
    return this.transcriptReader?.readItem === undefined
      ? { kind: "unsupported" }
      : { kind: "handler", handle: (message, context) => this.readTranscriptItem(message, context) };
  }

  // Not awaited, like the page read: a long output read must not hold this connection's input.
  private readTranscriptItem(message: TranscriptItemReadMessage, context: RouterHandlerContext): void {
    const reader = this.transcriptReader;
    const current = () => context.setupHostCurrent === undefined || this.matchesSetupTarget(context, message);
    if (!this.requireCurrent(message.requestId, context, current())) return;
    if (!this.isLiveConnection(context) || reader?.readItem === undefined) {
      return;
    }
    void reader.readItem(message, context).then((response) => {
      if (this.requireCurrent(message.requestId, context, current())) context.send(response);
    }).catch(this.diagnostics);
  }

  private async listDirectory(
    message: DirectoryListMessage,
    context: RouterHandlerContext,
  ): Promise<void> {
    if (!this.isLiveConnection(context) || this.directoryListingPort === undefined) {
      return;
    }
    const response = await this.directoryListingPort.list(message);
    if (!this.isLiveConnection(context)) {
      return;
    }
    if (response.type === "directory.listing" && "absolutePath" in response) {
      const displayName = response.relativePath.length === 0
        ? "root"
        : response.relativePath.split("/").at(-1) ?? response.relativePath;
      context.send({
        type: "directory.listing",
        requestId: response.requestId,
        nodeId: response.nodeId,
        relativePath: response.relativePath,
        displayName,
        directories: response.directories,
        truncated: response.truncated,
      });
      return;
    }
    context.send(response);
  }

  private async resolveDirectory(
    message: DirectoryResolveMessage,
    context: RouterHandlerContext,
  ): Promise<void> {
    if (!this.isLiveConnection(context) || this.directoryResolverPort === undefined) {
      return;
    }
    const response = await this.directoryResolverPort.resolve(message);
    if (!this.isLiveConnection(context)) {
      return;
    }
    if (response.type === "directory.resolved" && "absolutePath" in response) {
      context.send({
        type: "directory.resolved",
        requestId: response.requestId,
        nodeId: response.nodeId,
        relativePath: response.relativePath,
      });
      return;
    }
    context.send(response);
  }

  private async readCorpus(
    message: CorpusReadMessage,
    context: RouterHandlerContext,
  ): Promise<void> {
    if (!this.isLiveConnection(context) || this.corpusReaderPort === undefined) {
      return;
    }
    const cancelledReads = this.cancelledCorpusReads.get(context);
    if (cancelledReads?.delete(message.requestId) === true) return;
    const readControllers = this.corpusReadControllers.get(context);
    if (readControllers === undefined) return;
    const abortController = new AbortController();
    readControllers.set(message.requestId, abortController);
    try {
      const response = await this.corpusReaderPort.read(message, abortController.signal);
      if (abortController.signal.aborted || !this.isLiveConnection(context)) return;
      context.send(response);
    } finally {
      if (readControllers.get(message.requestId) === abortController) {
        readControllers.delete(message.requestId);
      }
    }
  }

  private cancelCorpus(message: CorpusCancelMessage, context: RouterHandlerContext): void {
    if (!this.isLiveConnection(context)) return;
    const abortController = this.corpusReadControllers.get(context)?.get(message.requestId);
    if (abortController !== undefined) {
      abortController.abort();
      return;
    }
    const cancelledReads = this.cancelledCorpusReads.get(context);
    if (cancelledReads === undefined || cancelledReads.has(message.requestId)) return;
    cancelledReads.add(message.requestId);
    if (cancelledReads.size <= MAX_QUEUED_CORPUS_CANCELLATIONS) return;
    const oldestRequestId = cancelledReads.values().next().value;
    if (oldestRequestId !== undefined) cancelledReads.delete(oldestRequestId);
  }

  private clearCorpusReads(context: RouterHandlerContext): void {
    const readControllers = this.corpusReadControllers.get(context);
    this.corpusReadControllers.delete(context);
    this.cancelledCorpusReads.delete(context);
    for (const abortController of readControllers?.values() ?? []) abortController.abort();
  }

  private async listCorpus(
    message: CorpusListMessage,
    context: RouterHandlerContext,
  ): Promise<void> {
    if (!this.isLiveConnection(context) || this.corpusReaderPort === undefined) {
      return;
    }
    const traversalOwner = this.corpusTraversalOwners.get(context);
    const response = await this.corpusReaderPort.list(message, traversalOwner);
    if (!this.isLiveConnection(context)) {
      await this.releaseCorpusResponseCursor(response, traversalOwner);
      return;
    }
    try {
      context.send(response);
    } catch (error: unknown) {
      await this.releaseCorpusResponseCursor(response, traversalOwner);
      throw error;
    }
  }

  private async listCorpusPrefixes(
    message: CorpusPrefixesMessage,
    context: RouterHandlerContext,
  ): Promise<void> {
    if (!this.isLiveConnection(context) || this.corpusReaderPort === undefined) {
      return;
    }
    const traversalOwner = this.corpusTraversalOwners.get(context);
    const response = await this.corpusReaderPort.prefixes(message, traversalOwner);
    if (!this.isLiveConnection(context)) {
      await this.releaseCorpusResponseCursor(response, traversalOwner);
      return;
    }
    try {
      context.send(response);
    } catch (error: unknown) {
      await this.releaseCorpusResponseCursor(response, traversalOwner);
      throw error;
    }
  }

  private async releaseCorpusResponseCursor(
    response: ServerMessage,
    owner: CorpusTraversalOwner | undefined,
  ): Promise<void> {
    if (owner === undefined
      || (response.type !== "corpus.listing" && response.type !== "corpus.prefixListing")
      || response.nextCursor === null) return;
    await this.corpusReaderPort?.releaseTraversalCursor?.(owner, response.nextCursor);
  }

  private async readCorpusStatus(
    message: CorpusStatusMessage,
    context: RouterHandlerContext,
  ): Promise<void> {
    if (!this.isLiveConnection(context) || this.corpusReaderPort === undefined) {
      return;
    }
    const response = await this.corpusReaderPort.status(message);
    if (!this.isLiveConnection(context)) {
      return;
    }
    context.send(response);
  }

  /** One handler for a switch of the permission mode and of the model. */
  private restartDisposition(): RouterDispositionTable["agent.restart"] & RouterDispositionTable["agent.model.restart"] & RouterDispositionTable["agent.speed.restart"] {
    return this.restartHandler === undefined
      ? { kind: "unsupported" }
      : { kind: "handler", handle: (message, context) => this.restartAgent(message, context) };
  }

  /**
   * The switch runs to its end even if the page that asked closes; only the reply is dropped. It is
   * not awaited: a wrap-up takes minutes, and the connection's queue must keep renewing its lease.
   */
  private restartAgent(message: AgentRestartMessage | AgentModelRestartMessage | AgentSpeedRestartMessage, context: RouterHandlerContext): void {
    const current = () => isLiveOperator(context);
    if (!this.requireCurrent(message.requestId, context, current())) return;
    if (!this.isLiveConnection(context) || this.restartHandler === undefined) {
      return;
    }
    void this.restartHandler.handle(message, context.ownerId, context.inputOrigin ?? "automation", current, () => isLiveOperator(context),
      this.clickTakeover(message.requestId, context))
      .catch((error: unknown): ServerMessage => ({
        type: "error",
        requestId: message.requestId,
        code: "internal",
        message: error instanceof Error ? error.message : String(error),
      }))
      .then((response) => {
        if (this.isLiveConnection(context)) {
          context.send(response);
        }
      });
  }

  private renameDisposition(): RouterDispositionTable["agent.rename"] {
    return this.renameHandler === undefined
      ? { kind: "unsupported" }
      : { kind: "handler", handle: (message, context) => this.renameAgent(message, context) };
  }

  private corpusPublicationDisposition(): RouterDispositionTable["corpus.publication"] {
    return this.corpusPublication === undefined
      ? { kind: "unsupported" }
      : { kind: "handler", handle: (message, context) => this.readCorpusPublication(message, context) };
  }

  private readCorpusPublication(message: CorpusPublicationMessage, context: RouterHandlerContext): void {
    if (!this.isLiveConnection(context) || this.corpusPublication === undefined) return;
    const canonicalNodeId = this.corpusPublication.canonicalNodeId();
    // Evidence about a machine other than the one the asker expects would pass as its own, so it is withheld.
    context.send({
      type: "corpus.publication.state",
      requestId: message.requestId,
      canonicalNodeId: canonicalNodeId ?? null,
      evidence: message.canonicalNodeId === canonicalNodeId
        ? this.corpusPublication.evidence()
        : { kind: "no-sample", reason: "report-foreign" },
    });
  }

  private corpusApprovalDisposition(): RouterDispositionTable["corpus.approval"] {
    return this.corpusApprovalHandler === undefined
      ? { kind: "unsupported" }
      : { kind: "handler", handle: (message, context) => this.handleCorpusApproval(message, context) };
  }

  private async handleCorpusApproval(message: CorpusApprovalMessage, context: RouterHandlerContext): Promise<void> {
    if (!this.isLiveConnection(context) || this.corpusApprovalHandler === undefined) return;
    const reply = await this.corpusApprovalHandler.handle(message, {
      ...context, signal: this.connectionSignal(context),
    });
    if (!this.isLiveConnection(context)) return;
    context.send(reply);
  }

  private async handleCorpusInbox(
    message: CorpusInboxRequest,
    context: RouterHandlerContext,
  ): Promise<void> {
    if (!this.isLiveConnection(context) || this.corpusInboxHandler === undefined) {
      return;
    }
    let response: ServerMessage;
    try {
      response = await this.corpusInboxHandler.handle(message, {
        ownerId: context.ownerId,
        signal: this.connectionSignal(context),
        ...(context.operatorAccess === undefined ? {} : { operatorAccess: context.operatorAccess }),
        automationCurrent: () => isLiveAutomation(context),
      });
    } catch (error: unknown) {
      response = {
        type: "error",
        requestId: message.requestId,
        code: "internal",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (!this.isLiveConnection(context)) {
      return;
    }
    context.send(response);
  }

  private async forgetAgent(
    message: AgentForgetMessage,
    context: RouterHandlerContext,
  ): Promise<void> {
    const current = () => this.hasMutationCredential(context);
    if (!this.requireCurrent(message.requestId, context, current())) return;
    if (!this.isLiveConnection(context) || this.forgetHandler === undefined) {
      return;
    }
    let response: ServerMessage;
    try {
      response = await this.forgetHandler.handle(message, context.ownerId, current);
    } catch (error: unknown) {
      response = {
        type: "error",
        requestId: message.requestId,
        code: "internal",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (!this.isLiveConnection(context)) {
      return;
    }
    context.send(response);
  }

  private parentDisposition(): RouterDispositionTable["agent.parent.set"] {
    return this.parentHandler === undefined ? { kind: "unsupported" } : { kind: "handler", handle: (message, context) => this.setParent(message, context) };
  }

  private async setParent(message: AgentParentSetMessage, context: RouterHandlerContext): Promise<void> {
    const current = () => this.hasMutationCredential(context);
    if (!this.requireCurrent(message.requestId, context, current())) return;
    if (!this.isLiveConnection(context) || this.parentHandler === undefined) return;
    let response: ServerMessage;
    const claim = this.clickTakeover(message.requestId, context);
    const takeover = claim === undefined ? undefined : { isLive: () => this.isLiveConnection(context), claim };
    try { response = await this.parentHandler.handle(message, context.ownerId, current, takeover); }
    catch { response = { type: "error", requestId: message.requestId, code: "internal", message: "Parent assignment unavailable" }; }
    if (this.isLiveConnection(context)) context.send(response);
  }

  private ticketDisposition(): RouterDispositionTable["agent.ticket.set"] {
    return this.ticketHandler === undefined ? { kind: "unsupported" } : { kind: "handler", handle: (message, context) => this.setTicket(message, context) };
  }

  private async setTicket(message: AgentTicketSetMessage, context: RouterHandlerContext): Promise<void> {
    const current = () => this.hasMutationCredential(context);
    if (this.ticketHandler === undefined || !this.requireCurrent(message.requestId, context, current())) return;
    const response = await this.ticketHandler.handle(message, context.ownerId, current);
    if (this.isLiveConnection(context)) context.send(response);
  }

  private async renameAgent(
    message: AgentRenameMessage,
    context: RouterHandlerContext,
  ): Promise<void> {
    const current = () => this.hasMutationCredential(context);
    if (!this.requireCurrent(message.requestId, context, current())) return;
    if (!this.isLiveConnection(context) || this.renameHandler === undefined) {
      return;
    }
    let response: ServerMessage;
    try {
      response = await this.renameHandler.handle(message, context.ownerId, current,
        this.clickTakeover(message.requestId, context));
    } catch (error: unknown) {
      response = {
        type: "error",
        requestId: message.requestId,
        code: "internal",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (!this.isLiveConnection(context)) {
      return;
    }
    context.send(response);
  }

  private async killAgent(
    message: AgentKillMessage,
    context: RouterHandlerContext,
  ): Promise<void> {
    const current = () => this.mayUseLease(context, message);
    if (!this.requireLeaseRoute(message.requestId, context, message)) return;
    if (!this.isLiveConnection(context) || this.killHandler === undefined) {
      return;
    }
    const killHandler = this.killHandler;
    const fromAgent = !isLiveOperator(context) && context.setupHostCurrent === undefined;
    const crewStop = message.callerScope === "crew";
    let actor: string | null | undefined = (fromAgent || crewStop) && message.callerPaneId !== undefined
      ? this.killCallerName(context.laneNodeId, message.callerPaneId) : crewStop ? null : undefined;
    let action = crewStop ? "lane-stop" : "orchestrator-stop";
    let unconfirmedCause: string | undefined;
    const audit = (outcome: object) => {
      if (actor === undefined) return;
      this.diagnostics(JSON.stringify({ action, requestId: message.requestId, actor, callerNodeId: context.laneNodeId,
        nodeId: message.nodeId, occurrenceId: message.occurrenceId, withLanesLeft: message.withLanesLeft === true, ...outcome }));
    };
    const refusal = fromAgent || crewStop ? () => {
      const protectedPane = this.#terminals?.requestRefusal(message, context);
      if (protectedPane !== undefined) return protectedPane.message;
      const result = agentStopPermission(message, context, this.feedConsumer, this.orchestratorStop, this.diagnostics);
      action = result.action ?? action;
      if ("refused" in result) {
        actor ??= null;
        return result.refused;
      }
      actor = result.actor ?? actor;
      return undefined;
    } : undefined;
    const response = await killHandler.handleClientMessage(
      message,
      context.ownerId,
      (stalled) => {
        this.sendKillStalled(context, stalled);
      },
      {
        connection: context,
        send: (report) => {
          this.sendKillReport(context, report);
        },
        onUnconfirmed: (cause) => { unconfirmedCause = cause; },
      },
      message.takeover === true
        ? {
            isLive: () => this.isLiveConnection(context),
            claim: (key) => this.claimForTakeover(message.requestId, key, context),
          }
        : undefined,
      current,
      refusal,
    ).catch((error: unknown) => {
      audit({ code: "internal", cause: error instanceof Error ? error.message : String(error) });
      throw error;
    });
    audit(response.type === "error" ? { code: response.code, cause: response.message }
      : { daemonResult: response.daemonResult, cause: response.daemonResult === "unknown"
        ? unconfirmedCause ?? "daemon close outcome unconfirmed" : undefined });
    if (!this.isLiveConnection(context)) {
      killHandler.ackNotSent(context, context.ownerId, response);
      return;
    }
    try {
      context.send(this.setupKillResponse(context, response, unconfirmedCause));
    } catch (error: unknown) {
      killHandler.ackNotSent(context, context.ownerId, response);
      throw error;
    }
    killHandler.ackSent(context, context.ownerId, response);
  }

  private setupKillResponse(context: RouterHandlerContext, response: ServerMessage, cause: string | undefined): ServerMessage {
    return response.type === "error" && (response.code === "target-not-found" || response.code === "no-lease")
      && cause === FEED_LOST_BEFORE_KILL_WRITE && context.setupHostCurrent?.() === true
      ? { ...response, daemonCode: FEED_LOST_BEFORE_KILL_WRITE } : response;
  }

  private killCallerName(nodeId: string | undefined, paneId: string): string | null {
    const matches = this.feedConsumer.getRoster().filter(entry => entry.nodeId === nodeId && entry.message.paneId === paneId);
    if (matches.length !== 1) return null;
    const { agentName, restoredName, name } = matches[0]!.message;
    return agentName ?? restoredName ?? name;
  }

  private sendStuckStarts({ requestId, nodeId }: AgentSpawnStuckListMessage, context: RouterHandlerContext): void {
    if (!this.isLiveConnection(context)) return;
    if (!isLiveOperator(context) && !isLiveAutomation(context)) {
      context.send({ type: "error", requestId, code: "unauthorized", message: "Operator sign-in required" });
      return;
    }
    if (this.listStuckStarts === undefined) {
      context.send({ type: "error", requestId, code: "unknown-message-type", message: "Stuck starts unavailable" });
      return;
    }
    context.send({ type: "agent.spawn.stuck.listed", requestId, nodeId, starts: this.listStuckStarts(nodeId) });
  }

  private unreleasableStart(nodeId: string, startAttemptId: string): string {
    return this.startRelease?.startEnded?.(nodeId, startAttemptId) === true ? "Start already ended" : "Reservation unavailable";
  }

  private releaseGeneration(nodeId: string, launch: ReturnType<LaneReservations["launchForRelease"]>) {
    const waiting = launch !== undefined && (JSON.parse(launch.record) as AgentLaunchRecord).waitingStart !== undefined;
    const generation = waiting ? this.startRelease?.currentLaunchGeneration?.(nodeId) : undefined;
    return { generation, tokenFields: waiting ? [generation] : [],
      unchanged: () => !waiting || generation === this.startRelease?.currentLaunchGeneration?.(nodeId) };
  }

  private async checkReleasePane(nodeId: string, before: ReturnType<LaneReservations["previewStartRelease"]>,
    launch: ReturnType<LaneReservations["launchForRelease"]>, requiresPaneProof: boolean, proofGeneration: number | undefined): Promise<"live" | "missing" | "unknown"> {
    const waiting = launch !== undefined && (JSON.parse(launch.record) as AgentLaunchRecord).waitingStart !== undefined;
    const terminalId = waiting ? launch.terminalId : null;
    return before?.paneId !== undefined && !(waiting && (terminalId === null || proofGeneration === undefined))
      ? await this.checkStartPane?.(nodeId, before.paneId, launch?.management === 1 && !requiresPaneProof,
        waiting ? proofGeneration : launch?.generation, terminalId, "release") ?? "unknown"
      : "unknown";
  }

  private async releaseStartReservation(message: AgentSpawnReleaseMessage, context: RouterHandlerContext): Promise<void> {
    const { requestId, nodeId, startAttemptId, confirmed, confirmationToken } = message;
    const current = () => isLiveOperator(context) || isLiveAutomation(context);
    if (!this.requireCurrent(requestId, context, current())) return;
    const requiresPaneProof = !isLiveOperator(context);
    const access = context.operatorAccess;
    const operator = access?.email ?? `local:${context.ownerId}`;
    const previewOwner = access?.assertion === undefined ? ["connection", access?.localOwnerId ?? context.ownerId] : ["access", access.email];
    const before = this.startRelease?.previewStartRelease(nodeId, startAttemptId);
    const launch = this.startRelease?.launchForRelease?.(nodeId, startAttemptId);
    if (confirmed && launch?.management === 1 && requiresPaneProof) {
      context.send({ type: "error", requestId, code: "unauthorized", message: "Operator confirmation required" });
      return;
    }
    const proof = this.releaseGeneration(nodeId, launch);
    const pane = await this.checkReleasePane(nodeId, before, launch, requiresPaneProof, proof.generation);
    if (!this.requireCurrent(requestId, context, current())) return;
    const reservation = this.startRelease?.previewStartRelease(nodeId, startAttemptId);
    if (reservation === undefined || JSON.stringify(before) !== JSON.stringify(reservation)
      || JSON.stringify(launch) !== JSON.stringify(this.startRelease?.launchForRelease?.(nodeId, startAttemptId))
      || !proof.unchanged()) {
      context.send({ type: "error", requestId, code: "internal", message: this.unreleasableStart(nodeId, startAttemptId) });
      return;
    }
    if (pane === "live") {
      context.send({ type: "error", requestId, code: "operation-conflict", message: "Pane is still live" });
      return;
    }
    if (requiresPaneProof && pane !== "missing") {
      context.send({ type: "error", requestId, code: "operation-conflict", message: "Could not verify the pane" });
      return;
    }
    const now = Date.now();
    const latestExpiry = now + START_RELEASE_CONFIRMATION_MS;
    const expiresAt = confirmed ? Number(confirmationToken?.split(".", 1)[0]) : latestExpiry;
    const signature = createHmac("sha256", this.startReleaseKey)
      .update(JSON.stringify([previewOwner, nodeId, startAttemptId, reservation, expiresAt, launch?.generation, pane,
        ...proof.tokenFields])).digest("hex");
    const token = `${expiresAt}.${signature}`;
    if (!confirmed) {
      context.send({ type: "agent.spawn.release.result", requestId, nodeId, startAttemptId, outcome: "confirm",
        reservation, confirmationToken: token, ...(requiresPaneProof ? { paneVerified: true } : {}),
        message: pane === "missing" ? "Release this start?" : "Could not verify the pane" });
      return;
    }
    const supplied = Buffer.from(confirmationToken ?? "");
    const expected = Buffer.from(token);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > latestExpiry ||
      supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      context.send({ type: "error", requestId, code: "unauthorized", message: "Preview the reservation again" });
      return;
    }
    if (this.startRelease?.releaseStart(nodeId, startAttemptId, operator, {
      paneId: reservation.paneId, pane, generation: launch?.generation, proofGeneration: proof.generation, operatorConfirmed: isLiveOperator(context),
    }) !== true) {
      context.send({ type: "error", requestId, code: "internal", message: "Reservation unavailable" });
      return;
    }
    const held = this.startRelease?.launchForRelease?.(nodeId, startAttemptId)?.held === 1;
    context.send({ type: "agent.spawn.release.result", requestId, nodeId, startAttemptId, outcome: "operator-release",
      ...(held ? { message: "Launch slot is still held" } : {}) });
  }

  private sendKillReport(context: RouterHandlerContext, message: AgentKillReportMessage): void {
    if (!this.isLiveConnection(context)) {
      return;
    }
    context.send(message);
  }

  private async answerQuestion(
    message: AgentQuestionAnswerMessage,
    context: RouterHandlerContext,
  ): Promise<void> {
    const current = () => this.hasMutationCredential(context);
    if (!this.requireCurrent(message.requestId, context, current())) return;
    if (!this.isLiveConnection(context) || this.answerHandler === undefined) {
      return;
    }
    const answerHandler = this.answerHandler;
    const takeover = this.takeoverStep(message, { nodeId: message.nodeId, sessionId: message.sessionId }, context);
    // An answer takes its turn with the session's input frames, so control moves in arrival order.
    const answer = (): Promise<ServerMessage> => {
      if (!current()) return Promise.resolve(operatorRequired(message.requestId));
      const step = takeover?.();
      if (step !== undefined && "type" in step) {
        return Promise.resolve(step);
      }
      return answerHandler.handleClientMessage(step === undefined ? message : { ...message, epoch: step.epoch }, context.ownerId, current);
    };
    const response = this.inputHandler === undefined
      ? await answer()
      : await this.inputHandler.runInSessionOrder(message.nodeId, message.sessionId, message.requestId, answer);
    if (!this.isLiveConnection(context)) {
      return;
    }
    context.send(response);
  }

  // An ownerId can be carried by a connection that never asked for this kill.
  private sendKillStalled(context: RouterHandlerContext, message: AgentKillStalledMessage): void {
    if (!this.isLiveConnection(context)) {
      return;
    }
    try {
      context.send(message);
    } catch (error: unknown) {
      this.diagnostics(error);
    }
  }

  private releaseLease(message: LeaseReleaseMessage, context: RouterHandlerContext): void {
    if (!this.leaseRequestAllowed(message, context)) return;
    if (this.reportPrompts?.release(message, context) === true) return;
    const key = "sessionId" in message
      ? { nodeId: message.nodeId, sessionId: message.sessionId }
      : occurrenceLeaseKey(message.nodeId, message.occurrenceId);
    const result = this.leases.release(
      key,
      context.ownerId,
      message.epoch,
      message.requestId,
    );
    const frame = { ...leaseResultForWire(result, occurrenceIdFromLeaseKey(key)), nodeId: message.nodeId };
    if (frame.type === "lease.released") {
      this.sendLeaseFrame(this.contexts.get(context.ownerId) ?? [], { ...frame, ...legacyLeaseNotification(frame.requestId) }, this.#terminals?.hidesLease(key) === true, context);
    }
    context.send(frame);
  }

  private broadcastLeaseEvent(event: LeaseTransitionEvent): void {
    if (event.kind === "transferred") {
      // One frame to everyone, owner included: it names both keys and the owner, so each client
      // reads the whole move from it instead of stitching a release and a grant together.
      const transferFrame = { ...event.wireMessage, nodeId: event.toKey.nodeId };
      const hidden = [event.fromKey, event.toKey].some(key => this.#terminals?.hidesLease(key) === true);
      for (const [, ownerContexts] of this.contexts) {
        this.sendLeaseFrame(ownerContexts, transferFrame, hidden);
      }
      return;
    }
    const claimant = event.kind === "granted" ? this.claimingContext : undefined;
    const leaseFrame = {
      ...leaseResultForWire(event.wireMessage, occurrenceIdFromLeaseKey(event.key)),
      ...legacyLeaseNotification(event.wireMessage.requestId),
      nodeId: event.key.nodeId,
    };
    const hidden = this.#terminals?.hidesLease(event.key) === true;
    const tellTheOwnerToo = claimant !== undefined || (event.kind === "released" && event.reason === "expired");
    for (const [ownerId, ownerContexts] of this.contexts) {
      if (ownerId === event.ownerId && !tellTheOwnerToo) {
        continue;
      }
      this.sendLeaseFrame(ownerContexts, leaseFrame, hidden, claimant);
    }
  }

  private sendLeaseFrame(
    ownerContexts: Iterable<RouterHandlerContext>,
    message: ServerMessage,
    hidden: boolean,
    except?: RouterHandlerContext,
  ): void {
    for (const context of ownerContexts) {
      if (context === except || this.hidesLeaseFrom(context, hidden)) continue;
      try {
        context.send(message);
      } catch (error: unknown) {
        this.diagnostics(error);
      }
    }
  }


  private removeFeedSubscriptions(context: RouterHandlerContext): void {
    const subscriptions = this.feedSubscriptions.get(context);
    if (subscriptions === undefined) {
      return;
    }
    this.feedSubscriptions.delete(context);
    for (const unsubscribe of subscriptions.values()) {
      unsubscribe();
    }
  }
}

type LeaseWireResult = LeaseGrantedMessage | LeaseRejectedMessage | LeaseReleasedMessage;

function leaseResultForWire(
  message: LeaseWireResult,
  occurrenceId: string | undefined,
): LeaseWireResult {
  if (occurrenceId === undefined) {
    return message;
  }
  if (!("sessionId" in message)) {
    return message;
  }
  const { sessionId: ignoredSessionId, ...messageWithoutSession } = message;
  void ignoredSessionId;
  return { ...messageWithoutSession, occurrenceId };
}

function sendPaneError(
  context: RouterHandlerContext,
  requestId: string,
  code: "internal" | "not-found" | "not-implemented" | "resync-required",
  message: string,
  fieldPath?: string,
): void {
  context.send({
    type: "error",
    requestId,
    code,
    message,
    ...(fieldPath === undefined ? {} : { fieldPath }),
  });
}

const START_RELEASE_CONFIRMATION_MS = 60_000;

/** The field a person changes to make the refused one-shot start acceptable. */
function oneShotRefusalField({ kind, name }: Readonly<{ kind: string | undefined; name: string }>): "oneShot" | "name" | "parentAgentId" {
  if (kind === "muse") return "oneShot";
  return isGroupLeader(roleForAgentName(name)) ? "name" : "parentAgentId";
}

function spawnProfileException(message: AgentSpawnMessage | AgentSpawnManagedMessage, setup: boolean): SpawnRequester["profileException"] {
  if (setup) return "setup";
  // Neither kind takes a profile.
  if (isDirectStartKind(message.kind)) return message.kind;
  if (message.resumeSessionId !== undefined) return "resume";
  // Fresh direct Codex uses the target's own configuration after a profile is published.
  if (message.type === "agent.spawn" && message.kind === "codex") return "unmanaged";
  return undefined;
}

// The access service has no lane socket either, so it is named before the web.
function startSource(context: RouterHandlerContext, setup: boolean, ticket: string | undefined): StartSource {
  if (setup) return { via: "setup" };
  if (context.laneNodeId !== undefined) return { via: "command", machine: context.laneNodeId, ticket: laneTicket(ticket) };
  return { via: context.automationExpiresAt === undefined ? "web" : "service", ticket: laneTicket(ticket) };
}

/** An unusable ticket is dropped, never refused, as on a command line start. */
const laneTicket = (ticket: string | undefined) => ticket !== undefined && isLaneTicketKey(ticket) ? ticket : undefined;

// The legacy lane-start helper reuses one wire ID. Scope its reservation to this connection and target.
function legacySpawnReservation(message: AgentSpawnMessage, context: RouterHandlerContext): AgentSpawnMessage {
  if (!isAutomationConnection(context) || message.requestId !== "lane-start-spawn") return message;
  const reservation = createHash("sha256").update(JSON.stringify([context.ownerId, message.nodeId, message.name])).digest("hex");
  return { ...message, requestId: `legacy-${reservation}` };
}

function legacyLeaseNotification(requestId: string | undefined): { requestId?: string } {
  return requestId === "lane-start-lease" || requestId === "lane-start-release" ? { requestId: "lease-notification" } : {};
}

const orchestratorRequest = (role: ReturnType<typeof operatorStartRole> | undefined): Pick<SpawnRequester, "orchestrator" | "onCairnAgentId" | "onStarted"> =>
  role === undefined ? {} : { orchestrator: true, onCairnAgentId: role.minted, onStarted: role.started };

/** Why this one-shot start could never be closed, as the reply that refuses it. */
function unclosableOneShot(message: AgentSpawnMessage | AgentSpawnManagedMessage): ErrorMessage | undefined {
  const why = message.oneShot === true
    ? oneShotRefusal({ kind: message.kind, name: message.name, hasParent: message.parentAgentId !== null }) : undefined;
  return why === undefined ? undefined
    : { type: "error", requestId: message.requestId, code: "validation-failed", message: why, fieldPath: oneShotRefusalField(message) };
}

/** The one place that says who may start an orchestrator, and with which start. */
function orchestratorOrigin(message: AgentSpawnMessage | AgentSpawnManagedMessage, context: RouterHandlerContext,
  setup: boolean): ErrorMessage | undefined {
  const { requestId } = message;
  if (setup || isAutomationConnection(context) || !isLiveOperator(context)) {
    return { type: "error", requestId, code: "unauthorized", message: "Only your own page can start an orchestrator" };
  }
  const never = orchestratorStartRefusal({ resumed: message.resumeSessionId !== undefined, oneShot: message.oneShot === true });
  return never === undefined ? undefined : { type: "error", requestId, code: "validation-failed", message: never, fieldPath: "orchestrator" };
}

export function operatorRequired(requestId: string): ErrorMessage {
  return { type: "error", requestId, code: "unauthorized", message: "Operator sign-in required" };
}
