import { createPaneSizeSender } from "./pane-size.ts";
import type { SendPaneSize } from "../../shared/paneSize.ts";
import type { CancelReply } from "../send/index.ts";
import { SESSION_COMMAND_CAPABILITY, isSessionCommandText } from "@cairn/contract/fleet";
import type { GlossarySource } from "@cairn/chat-view/glossarySource";
import { toast } from "sonner";
import { TRANSPORT_DROP_CAPABILITY } from "@cairn/contract/protocol";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type {
  AgentCompactRequestMessage,
  AgentFeedSubscribeMessage,
  FleetJoinAnswerMessage,
  FleetMachineNameSetMessage,
  AgentKillMessage,
  AgentForgetMessage,
  AgentQuestionAnswerMessage,
  AgentRenameMessage,
  AgentParentSetMessage,
  AgentModelRestartMessage,
  AgentRestartMessage,
  AgentSpeedRestartMessage,
  CodexSpeed,
  ModelPair,
  AgentPermissionMode,
  CorpusCancelMessage,
  CorpusDiscardMessage,
  CorpusInboxMessage,
  CorpusPromoteMessage,
  CorpusReadMessage,
  AgentFeedStatusMessage,
  CorpusStatusMessage,
  DirectoryListMessage,
  DirectoryResolveMessage,
  OccurrenceKeysMessage,
  PaneRecentReadMessage,
  AgentSessionsListMessage,
  ServerMessage,
  LeaseClaimMessage,
  LeaseRenewMessage,
  LeaseReleaseMessage,
  SessionInputMessage,
  SessionKeysMessage,
  InputLineRows,
  PromptDeliveryWay,
  TranscriptItemReadMessage,
  TranscriptReadMessage,
} from "@cairn/contract";
import {
  AGENT_COMPACT_CAPABILITY,
  CANCEL_CALL_DEADLINE_MILLISECONDS,
  PROMPT_ATTACHMENTS_CAPABILITY,
  JOIN_ANSWER_ROLE_CAPABILITY,
  LEASE_RENEW_CAPABILITY,
  TRACKED_WORK_SLICES_CAPABILITY,
  checkEncodedPromptAttachments,
  type EncodedPromptAttachment,
} from "@cairn/contract";

import {
  OPAQUE_UPGRADE_REFUSAL_MESSAGE,
  classifyClientHelloTransportFailure,
  createClientHelloExchange,
  createClientRequestId,
  createOpaquePreHelloGate,
  createPromptRequestId,
  decodeServerMessageFrame,
  parseDecodedServerMessageFrame,
  isOpaqueTransportFailure,
  isUnauthenticatedFailure,
  isNamedHelloRefusal,
  probeSidecarReachability,
  type ClientHelloFailure,
  type SidecarReachability,
} from "./hello.ts";
import { createFleetWakeProbe, listenForPageWake } from "./page-wake.ts";
import { transportReporter } from "./transport-outages.ts";
import { isTransportReportReply, protectReporting } from "./transport-report-queue.ts";
import { createFleetHealthReader, type FleetHealthReader } from "./fleet-health.ts";
import { createPublishApproval, type PublishApprovalControl } from "./publish-approval.ts";
import { createTrackedWorkReader, type TrackedWorkReader } from "./tracked-work.ts";
import { createGlossaryClient } from "./glossary.ts";
import { createUsageReader, type UsageReader } from "./usage.ts";
import { RAIL_GROUPS_CAPABILITY } from "@cairn/contract";
import { createStuckStartsTransport } from "./stuck-starts.ts";
import { createAgentRestartsTransport } from "./agent-restarts.ts";
import type { AgentRestartsClient } from "../../shared/fleet/agent-restarts.ts";
import { createAgentRolesTransport } from "./agent-roles.ts";
import type { AgentRolesClient } from "../../shared/fleet/agent-roles.ts";
import type { StuckStartsClient } from "../../shared/fleet/stuck-starts.ts";
import { createOperatorAskTransport, type OperatorAskClient } from "./operator-asks.ts";
import { createTerminalTransport } from "./terminals.ts";
import { createMachineUpdateTransport } from "./machine-updates.ts";
import type { TerminalClient } from "../../shared/fleet/terminals.ts";
import type { DisplayHold } from "../../shared/fleet/displayHold.ts";
import type { MachineUpdateClient } from "../../shared/fleet/machine-updates.ts";
import {
  createSidecarSocketProtocols,
  redactTransportDiagnostic,
  resolveSidecarWebSocketUrl,
} from "./sidecar.ts";
import { readResumeToken, rememberResumeToken } from "./ownerIdentity.ts";
import {
  useAgentSocket,
  type AgentSocketCallbacks,
  type AgentSocketStatus,
} from "./hooks/useAgentSocket.ts";
import { clearAccessRefusal, rememberAccessRefusal, type AuthContext } from "../../app/auth.ts";
import { LiveFleetSource } from "../../shared/fleet/liveSource.ts";
import { inputInferenceAvailable } from "../../shared/fleet/inputReading.ts";
import type { FleetTransportState, SaveMachineName } from "../../shared/fleet/model.js";
import {
  isLeaseMessage,
  LeaseStateStore,
  occurrenceLeaseKey,
  type LeaseKey,
} from "../lease/index.ts";
import {
  FRAME_TOO_LARGE_TEXT,
  SendStateStore,
  clientFrameFits,
  type SendKey,
  type SendKind,
  type ClearLineReply,
  type SendTransportContextValue,
} from "../send/index.ts";
import {
  SpawnStateStore,
  DirectoryListingStore,
  DirectoryResolveStore,
  PastConversationsStore,
  type SessionListKind,
  type SpawnDraft,
} from "../spawn/index.ts";
import {
  KillStateStore,
  type KillSendRequest,
} from "../kill/index.ts";
import { ForgetStateStore, type ForgetTarget } from "../forget/index.ts";
import { RenameStateStore, type RenameTarget } from "../rename/index.ts";
import { ParentStateStore, type ParentTarget, type ParentChoice } from "../parent/index.ts";
import { RestartStateStore, type RestartTarget } from "../restart/index.ts";
import { AnswerStateStore } from "../answer/index.ts";
import { KeyboardStateStore, NOT_SENT_NOTICE, type KeyboardDeliveryListener } from "../keyboard/index.ts";
import { PaneRecentStore } from "../recent-history/index.ts";
import {
  ChatTranscriptStore,
  itemReadProtocolGap,
  type ChatTranscriptTransport,
  type TranscriptReadOutcome,
  type TranscriptReadRequest,
} from "../chat/index.ts";
import {
  CorpusListingTransportCoordinator,
  CorpusInboxStore,
  CorpusStateStore,
  type CorpusInboxActionOutcome,
  type CorpusListingTransportIntent,
  type CorpusPromoteOptions,
  type CorpusListMessage,
  type CorpusPrefixesMessage,
} from "../corpus/index.ts";

export interface LiveFleetAuth {
  token?: string;
  /** An Access session proves itself on the upgrade, so it dials with no token of its own. */
  accessSession?: boolean;
  localSignIn?: string | undefined;
  checkSignIn?: AuthContext["checkSignIn"];
  signInExpiry?: AuthContext["signInExpiry"];
}

const UNCONFIRMED_CLEAR: ClearLineReply = { failed: "Clear unconfirmed" };
const UNCONFIRMED_CANCEL: CancelReply = { failed: "Cancel unconfirmed" };

type SessionCommandReply = Readonly<{ outcome: "delivered" }> |
  Readonly<{ outcome: "refused" | "unknown" | "menu-open"; reason: string; inputLine?: InputLineRows }>;
type CompactTransport = NonNullable<SendTransportContextValue["compact"]>;
type CompactReply = Awaited<ReturnType<CompactTransport["request"]>>;
const UNKNOWN_COMPACT: CompactReply = { outcome: "unknown" };
const SESSION_COMMAND_REPLY_WAIT_MS = 30_000;
/** Longer than the host's own limit, so its answer is not given up on first. */
const CANCEL_REPLY_WAIT_MS = CANCEL_CALL_DEADLINE_MILLISECONDS + 5_000;
const UNKNOWN_SESSION_COMMAND: SessionCommandReply = { outcome: "unknown", reason: "Command delivery unknown" };

export interface UseLiveFleetSourceResult {
  usage: UsageReader;
  trackedWork: TrackedWorkReader;
  glossary: GlossarySource;
  operatorAsks: OperatorAskClient;
  terminals: TerminalClient;
  machineUpdates: MachineUpdateClient;
  stuckStarts: StuckStartsClient | undefined;
  agentRestarts: AgentRestartsClient | undefined;
  agentRoles: AgentRolesClient;
  saveMachineName: SaveMachineName;
  fleetHealth: FleetHealthReader;
  publishApproval: PublishApprovalControl;
  answerJoin: (joinRequestId: string, decision: "approve" | "deny") => boolean;
  source: LiveFleetSource;
  nodeId?: string | undefined;
  status: AgentSocketStatus;
  leaseStore: LeaseStateStore;
  sendStore: SendStateStore;
  keyboardStore: KeyboardStateStore;
  spawnStore: SpawnStateStore;
  killStore: KillStateStore;
  forgetStore: ForgetStateStore;
  renameStore: RenameStateStore;
  parentStore: ParentStateStore;
  restartStore: RestartStateStore;
  answerStore: AnswerStateStore;
  directoryStore: DirectoryListingStore;
  directoryResolveStore: DirectoryResolveStore;
  corpusStore: CorpusStateStore;
  inboxStore: CorpusInboxStore;
  paneRecentStore: PaneRecentStore;
  pastConversationsStore: PastConversationsStore;
  chatTranscript: ChatTranscriptTransport;
  claimLease: (key: LeaseKey) => boolean;
  renewLease: (key: LeaseKey, epoch: number) => boolean;
  releaseLease: (key: LeaseKey, epoch: number) => boolean;
  sendInput: (key: SendKey, epoch: number, text: string) => boolean;
  sendKeys: (key: SendKey, epoch: number, data: string, onHeldDelivery?: KeyboardDeliveryListener, purpose?: "stop") => boolean;
  sendTerminalReply: (key: SendKey, epoch: number, data: string) => boolean;
  takeoverAvailable: () => boolean;
  effortKeysAvailable: () => boolean;
  compact: CompactTransport;
  sessionCommandsAvailable: (nodeId: string) => boolean;
  sendSessionCommand: (key: SendKey, epoch: number, text: string) => Promise<SessionCommandReply>;
  clearInputLine: NonNullable<SendTransportContextValue["clearInputLine"]>;
  cancelWaiting: NonNullable<SendTransportContextValue["cancelWaiting"]>;
  sendPrompt: (
    key: SendKey,
    epoch: number,
    text: string,
    attachments?: readonly EncodedPromptAttachment[],
    delivery?: PromptDeliveryWay,
  ) => boolean;
  attachmentsNegotiated: () => boolean;
  sendAnswer: (
    key: LeaseKey,
    agentId: string,
    questionId: string,
    epoch: number,
    answer: string,
    freeText?: boolean,
    open?: boolean,
  ) => string | null;
  spawnAgent: (draft: SpawnDraft, previousRequestId?: string) => string | null;
  listDirectory: (nodeId: string, relativePath: string) => string | null;
  resolveDirectory: (nodeId: string, path: string) => string | null;
  listSessions: (nodeId: string, kind: SessionListKind, workingDirectory: string) => string | null;
  readPaneRecent: (nodeId: string, paneId: string) => string | null;
  sendKill: (key: LeaseKey, epoch: number, target: KillSendRequest, takeover?: boolean) => boolean;
  killTakeoverAvailable: () => boolean;
  sendForget: (target: ForgetTarget) => boolean;
  sendRename: (target: RenameTarget, epoch: number, name: string) => boolean;
  sendPaneSize: SendPaneSize;
  sendParent: (target: ParentTarget, epoch: number, parent: ParentChoice) => boolean;
  sendRestart: (target: RestartTarget, epoch: number, permissionMode: AgentPermissionMode, forRole?: true, codexSpeed?: CodexSpeed, modelPair?: ModelPair) => boolean;
  restartAvailable: () => boolean;
  requestCorpusStatus: (nodeId: string) => string | null;
  requestCorpusListing: (nodeId: string, prefix?: string, depth?: number) => string | null;
  requestCorpusPrefixes: (nodeId: string, prefix?: string, depth?: number) => string | null;
  readCorpus: (nodeId: string, relativePath: string) => string | null;
  cancelCorpus: (nodeId: string, requestId: string) => void;
  requestInbox: (nodeId: string) => string | null;
  promoteInbox: (nodeId: string, stagedRelativePath: string, options: CorpusPromoteOptions) => Promise<CorpusInboxActionOutcome>;
  discardInbox: (nodeId: string, stagedRelativePath: string) => Promise<CorpusInboxActionOutcome>;
  close: () => void;
}

export function transportStateForSocketStatus(
  status: AgentSocketStatus,
): FleetTransportState {
  if (status === "missing-auth") {
    return "unauthenticated";
  }
  if (status === "closed" || status === "disabled") {
    return "down";
  }
  if (status === "authenticated") {
    return "live";
  }
  return "connecting";
}

interface RailGroupsSocketClient {
  readonly display: Pick<DisplayHold<unknown>, "update" | "clear">;
  connect(send: (payload: string) => boolean): void;
  disconnect(): void;
  receive(message: ServerMessage): boolean;
}

export interface LiveFleetSocketRefs {
  railGroups?: RailGroupsSocketClient;
  usageNow?: () => number;
  sendRef: { current: (payload: string) => boolean };
  closeForReconnectRef: { current: () => void };
  closeRef?: { current: () => void };
  /** Checks reachability and Access at the retry threshold. */
  probeReachabilityRef?: { current: () => Promise<SidecarReachability> };
  signInExpiry?: AuthContext["signInExpiry"];
}

export interface LiveFleetSocketBridge {
  usage: UsageReader;
  trackedWork: TrackedWorkReader;
  glossary: GlossarySource;
  terminals: TerminalClient;
  machineUpdates: MachineUpdateClient;
  operatorAsks: OperatorAskClient;
  saveMachineName: SaveMachineName;
  stuckStarts: Pick<ReturnType<typeof createStuckStartsTransport>, "request" | "subscribe" | "available">;
  agentRestarts: Pick<ReturnType<typeof createAgentRestartsTransport>, "request" | "subscribe" | "available">;
  agentRoles: AgentRolesClient;
  fleetHealth: FleetHealthReader;
  publishApproval: PublishApprovalControl;
  answerJoin: (joinRequestId: string, decision: "approve" | "deny") => boolean;
  callbacks: {
    onOpen: NonNullable<AgentSocketCallbacks["onOpen"]>;
    onMessage: NonNullable<AgentSocketCallbacks["onMessage"]>;
    onError: NonNullable<AgentSocketCallbacks["onError"]>;
    onConnectionFailure: NonNullable<AgentSocketCallbacks["onConnectionFailure"]>;
    onClose: NonNullable<AgentSocketCallbacks["onClose"]>;
    onDispose: NonNullable<AgentSocketCallbacks["onDispose"]>;
    onIntentionalClose: NonNullable<AgentSocketCallbacks["onIntentionalClose"]>;
  };
  hasFailure: () => boolean;
  checkOnWake: () => void;
  claimLease: (key: LeaseKey) => boolean;
  renewLease: (key: LeaseKey, epoch: number) => boolean;
  releaseLease: (key: LeaseKey, epoch: number) => boolean;
  sendInput: (key: SendKey, epoch: number, text: string) => boolean;
  sendKeys: UseLiveFleetSourceResult["sendKeys"];
  sendTerminalReply: (key: SendKey, epoch: number, data: string) => boolean;
  takeoverAvailable: () => boolean;
  effortKeysAvailable: () => boolean;
  compact: CompactTransport;
  sessionCommandsAvailable: (nodeId: string) => boolean;
  sendSessionCommand: (key: SendKey, epoch: number, text: string) => Promise<SessionCommandReply>;
  clearInputLine: NonNullable<SendTransportContextValue["clearInputLine"]>;
  cancelWaiting: NonNullable<SendTransportContextValue["cancelWaiting"]>;
  sendPrompt: (
    key: SendKey,
    epoch: number,
    text: string,
    attachments?: readonly EncodedPromptAttachment[],
    delivery?: PromptDeliveryWay,
  ) => boolean;
  attachmentsNegotiated: () => boolean;
  sendAnswer: (
    key: LeaseKey,
    agentId: string,
    questionId: string,
    epoch: number,
    answer: string,
    freeText?: boolean,
    open?: boolean,
  ) => string | null;
  spawnAgent: (draft: SpawnDraft, previousRequestId?: string) => string | null;
  listDirectory: (nodeId: string, relativePath: string) => string | null;
  resolveDirectory: (nodeId: string, path: string) => string | null;
  listSessions: (nodeId: string, kind: SessionListKind, workingDirectory: string) => string | null;
  readPaneRecent: (nodeId: string, paneId: string) => string | null;
  readTranscript: ChatTranscriptTransport["readTranscript"];
  readTranscriptItem: NonNullable<ChatTranscriptTransport["readTranscriptItem"]>;
  sendKill: (key: LeaseKey, epoch: number, target: KillSendRequest, takeover?: boolean) => boolean;
  killTakeoverAvailable: () => boolean;
  sendForget: (target: ForgetTarget) => boolean;
  sendRename: (target: RenameTarget, epoch: number, name: string) => boolean;
  sendPaneSize: SendPaneSize;
  sendParent: (target: ParentTarget, epoch: number, parent: ParentChoice) => boolean;
  sendRestart: (target: RestartTarget, epoch: number, permissionMode: AgentPermissionMode, forRole?: true, codexSpeed?: CodexSpeed, modelPair?: ModelPair) => boolean;
  restartAvailable: () => boolean;
  requestCorpusStatus: (nodeId: string) => string | null;
  requestCorpusListing: (nodeId: string, prefix?: string, depth?: number) => string | null;
  requestCorpusPrefixes: (nodeId: string, prefix?: string, depth?: number) => string | null;
  readCorpus: (nodeId: string, relativePath: string) => string | null;
  cancelCorpus: (nodeId: string, requestId: string) => void;
  requestInbox: (nodeId: string) => string | null;
  promoteInbox: (nodeId: string, stagedRelativePath: string, options: CorpusPromoteOptions) => Promise<CorpusInboxActionOutcome>;
  discardInbox: (nodeId: string, stagedRelativePath: string) => Promise<CorpusInboxActionOutcome>;
}

/** Key names the terminal sends for chords without a byte of their own. */
const NAMED_TERMINAL_KEYS: ReadonlySet<string> = new Set(["ctrl+enter"]);

function isPrintableTerminalText(data: string): boolean {
  if (data.length === 0 || data === " " || NAMED_TERMINAL_KEYS.has(data)) {
    return false;
  }
  for (const character of data) {
    const characterCodePoint = character.codePointAt(0);
    if (
      characterCodePoint !== undefined
      && (characterCodePoint <= 0x1F
        || characterCodePoint === 0x7F
        || (characterCodePoint >= 0x80 && characterCodePoint <= 0x9F))
    ) {
      return false;
    }
  }
  return true;
}

export function createLiveFleetSocketBridge(
  source: LiveFleetSource,
  refs: LiveFleetSocketRefs,
  leaseStore: LeaseStateStore = new LeaseStateStore(),
  getToken: () => string | undefined = () => undefined,
  shouldMarkConnectionLost: () => boolean = () => true,
  resetConnectionLossSuppression: () => void = () => undefined,
  sendStore: SendStateStore = new SendStateStore(),
  spawnStore: SpawnStateStore = new SpawnStateStore(),
  killStore: KillStateStore = new KillStateStore(),
  answerStore: AnswerStateStore = new AnswerStateStore(),
  directoryOrKeyboardStore: DirectoryListingStore | KeyboardStateStore = new DirectoryListingStore(),
  keyboardStoreArgument?: KeyboardStateStore,
  corpusStore: CorpusStateStore = new CorpusStateStore(),
  onNodeIdChange: (nodeId: string | undefined) => void = () => undefined,
  directoryResolveStoreArgument: DirectoryResolveStore = new DirectoryResolveStore(),
  forgetStore: ForgetStateStore = new ForgetStateStore(),
  inboxStore: CorpusInboxStore = new CorpusInboxStore(),
  paneRecentStore: PaneRecentStore = new PaneRecentStore(),
  chatTranscriptStore: ChatTranscriptStore = new ChatTranscriptStore(),
  renameStore: RenameStateStore = new RenameStateStore(),
  pastConversationsStore: PastConversationsStore = new PastConversationsStore(),
  restartStore: RestartStateStore = new RestartStateStore(),
  parentStore: ParentStateStore = new ParentStateStore(),
): LiveFleetSocketBridge {
  const directoryStore = directoryOrKeyboardStore instanceof DirectoryListingStore
    ? directoryOrKeyboardStore
    : new DirectoryListingStore();
  const keyboardStore = directoryOrKeyboardStore instanceof KeyboardStateStore
    ? directoryOrKeyboardStore
    : keyboardStoreArgument ?? new KeyboardStateStore();
  const directoryResolveStore = directoryResolveStoreArgument;
  const publishApproval = createPublishApproval((payload) => refs.sendRef.current(payload));
  const paneSize = createPaneSizeSender((payload) => refs.sendRef.current(payload));
  const fleetHealth = createFleetHealthReader((payload) => refs.sendRef.current(payload), refs.usageNow);
  const usage = createUsageReader((payload) => refs.sendRef.current(payload), refs.usageNow);
  const trackedWork = createTrackedWorkReader((payload) => refs.sendRef.current(payload), refs.usageNow);
  const glossary = createGlossaryClient((payload) => refs.sendRef.current(payload));
  const { railGroups } = refs;
  const operatorAsks = createOperatorAskTransport((payload) => refs.sendRef.current(payload));
  const stuckStarts = createStuckStartsTransport((payload) => refs.sendRef.current(payload));
  const agentRestarts = createAgentRestartsTransport((payload) => refs.sendRef.current(payload));
  const terminals = createTerminalTransport((payload) => refs.sendRef.current(payload));
  const machineUpdates = createMachineUpdateTransport((payload) => refs.sendRef.current(payload));
  const agentRoles = createAgentRolesTransport((payload) => refs.sendRef.current(payload));
  let helloExchange: ReturnType<typeof createClientHelloExchange> | null = null;
  let helloFailure: ClientHelloFailure | null = null;
  const wakeProbe = createFleetWakeProbe(
    (payload) => refs.sendRef.current(payload),
    createClientRequestId("fleet-wake"),
  );
  let wakeCheck: (() => void) | undefined;
  let authenticatedSocket = false;
  const pendingMachineNameSaves = new Map<string, (saved: boolean) => void>();
  let approvalNodeId: string | undefined;
  let negotiatedProtocolVersion: number | undefined;
  let sidecarOffersAttachments = false;
  let sidecarOffersCompact = false;
  const pendingCompacts = new Map<string, (reply: CompactReply) => void>();
  let sidecarOffersSessionCommands = false;
  const sessionCommandMachines = new Set<string>();
  const pendingSessionCommands = new Map<string, (reply: SessionCommandReply) => void>();
  const pendingLineClears = new Map<string, (reply: ClearLineReply) => void>();
  const pendingCancels = new Map<string, (reply: CancelReply) => void>();
  let leaseControlsNegotiated = false;
  let joinRoleNegotiated = false;
  // The terminal's own input, so a refusal of it shows Not sent until the operator types again.
  const terminalInputRequests = new Map<string, SendKey>();
  const pendingOccurrenceKeys = new Map<string, Readonly<{
    key: LeaseKey;
    epoch: number;
    message: OccurrenceKeysMessage;
  }>>();
  const listingTransport = new CorpusListingTransportCoordinator(
    (payload) => refs.sendRef.current(payload),
  );
  corpusStore.configureListingLifecycle({
    cancelUnsent: () => listingTransport.cancelUnsent(),
  });

  const machineAcceptsOccurrenceKeys = (nodeId: string): boolean => (
    source.snapshot().feeds.find((machineFeed) => machineFeed.machine === nodeId)
      ?.actionCapabilities?.includes("pane.keys") === true
  );

  // Input past its deadline has failed; a key still held for the machine must never go out after it.
  keyboardStore.onRequestExpired((requestId) => {
    pendingOccurrenceKeys.delete(requestId);
    markTerminalInputNotSent(requestId);
  });

  function flushPendingOccurrenceKeys(): void {
    for (const [requestId, pending] of pendingOccurrenceKeys) {
      if (!machineAcceptsOccurrenceKeys(pending.key.nodeId)) {
        continue;
      }
      pendingOccurrenceKeys.delete(requestId);
      if (!keyboardStore.isPending(requestId)) {
        continue;
      }
      const currentLease = leaseStore.get(pending.key);
      // Input that takes control goes out whoever holds the agent now; the sidecar decides.
      if (pending.message.takeover !== true && (currentLease.kind !== "yours" || currentLease.epoch !== pending.epoch)) {
        keyboardStore.markRequestRefused(requestId, "keyboard lease changed while machine authority was pending");
        markTerminalInputNotSent(requestId);
        sendStore.receive({
          type: "error",
          requestId,
          code: "no-lease",
          message: "machine authority became usable after the occurrence lease changed",
        });
        continue;
      }
      try {
        if (!refs.sendRef.current(JSON.stringify(pending.message))) {
          markTerminalInputNotSent(requestId);
          keyboardStore.markRequestRefused(requestId, "socket was not ready after machine authority acknowledgement");
          sendStore.markRequestUnknown(requestId, "socket was not ready after machine authority acknowledgement");
        }
      } catch {
        markTerminalInputNotSent(requestId);
        keyboardStore.markRequestRefused(requestId, "socket send failed after machine authority acknowledgement");
        sendStore.markRequestUnknown(requestId, "socket send failed after machine authority acknowledgement");
      }
    }
  }

  source.subscribe((snapshot) => {
    railGroups?.display.update(snapshot.transport);
    terminals.client.display?.update(snapshot.transport);
    operatorAsks.client.display.update(snapshot.transport);
    flushPendingOccurrenceKeys();
  });

  const redactError = (error: unknown): Error => {
    const errorValue = asError(error);
    return new Error(redactTransportDiagnostic(errorValue.message, getToken()));
  };

  const handleHelloFailure = (failure: ClientHelloFailure): void => {
    if (isNamedHelloRefusal(failure.type)) opaquePreHelloGate.reset();
    publishApproval.disconnect();
    approvalNodeId = undefined;
    usage.disconnect();
    trackedWork.disconnect();
    glossary.disconnect();
    railGroups?.disconnect();
    operatorAsks.disconnect();
    stuckStarts.disconnect();
    agentRestarts.disconnect();
    terminals.disconnect();
    machineUpdates.disconnect();
    agentRoles.disconnect();
    fleetHealth.disconnect();
    if (!authenticatedSocket) {
      helloFailure = failure;
    }
    if (isUnauthenticatedFailure(failure.type)) {
      fleetHealth.deny();
      rememberAccessRefusal();
    }
    const transportState = isUnauthenticatedFailure(failure.type)
      ? "unauthenticated"
      : "down";
    const terminalFailure = isUnauthenticatedFailure(failure.type) || failure.type === "version-mismatch";
    const diagnosticError = redactError(failure.error);
    source.setTransportState(transportState, diagnosticError.message, terminalFailure ? { clearUpdate: true } : undefined);
    source.reportProtocolError(diagnosticError);
    if (terminalFailure) {
      refs.closeRef?.current();
    }
  };

  const opaquePreHelloGate = createOpaquePreHelloGate({
    probe: () => refs.probeReachabilityRef?.current() ?? Promise.resolve("reachable"),
    signInExpiry: refs.signInExpiry,
    onRefused: (failureCount) => {
      helloExchange?.cancel();
      helloExchange = null;
      handleHelloFailure({
        type: "credential-refusal",
        error: new Error(OPAQUE_UPGRADE_REFUSAL_MESSAGE(failureCount)),
      });
    },
  });

  const handleSocketOpen: NonNullable<AgentSocketCallbacks["onOpen"]> = (
    _event,
    markAuthenticated,
    closeForReconnect,
    fleetSubscribed,
  ): void => {
    wakeProbe.reset();
    wakeCheck = undefined;
    listingTransport.openEpoch();
    publishApproval.disconnect();
    approvalNodeId = undefined;
    if (authenticatedSocket) {
      usage.disconnect();
      trackedWork.disconnect();
      glossary.disconnect();
      railGroups?.disconnect();
      operatorAsks.disconnect();
      stuckStarts.disconnect();
      agentRestarts.disconnect();
      terminals.disconnect();
      machineUpdates.disconnect();
      agentRoles.disconnect();
      fleetHealth.disconnect();
    }
    helloExchange?.cancel();
    helloExchange = null;
    authenticatedSocket = false;
    negotiatedProtocolVersion = undefined;
    sidecarOffersAttachments = false;
    sidecarOffersCompact = false;
    sidecarOffersSessionCommands = false;
    sessionCommandMachines.clear();
    leaseControlsNegotiated = false;
    joinRoleNegotiated = false;
    source.setNegotiatedVersion(undefined);
    onNodeIdChange(undefined);
    resetConnectionLossSuppression();
    helloFailure = null;
    refs.closeForReconnectRef.current = closeForReconnect;
    source.beginTransportRecovery();
    const presentedResumeToken = readResumeToken();
    const nextHelloExchange = createClientHelloExchange({
      ...(presentedResumeToken === undefined ? {} : { resumeToken: presentedResumeToken }),
      send: (payload: string) => refs.sendRef.current(payload),
      markAuthenticated,
      reportTransportDrops: true,
      onAuthenticated: (send, acknowledgement) => {
        const subscribe: AgentFeedSubscribeMessage = {
          type: "agent.feed.subscribe",
          requestId: createClientRequestId("feed"),
        };
        // This socket is the one that writes the tab's resume token. The terminal socket only
        // reads it, so two sockets opening at once on a fresh page cannot each store a different
        // one. The ownerId below is public and comes from this same acknowledgement.
        rememberResumeToken(acknowledgement.resumeToken);
        // A tab that presented a token does not know what it owns until the replay lands, and the
        // roster arrives on the same subscription, so every key stays unheard rather than
        // unclaimed until then.
        if (presentedResumeToken !== undefined) {
          leaseStore.beginResumeSettling();
        }
        // Before the subscription, so the first lease frame it brings back already has an owner
        // id to compare against, and no listing from an earlier connection adopts its replay.
        leaseStore.beginRosterReplay();
        leaseStore.setConnectionIdentity(acknowledgement.ownerId);
        negotiatedProtocolVersion = acknowledgement.protocolVersion;
        sidecarOffersAttachments = acknowledgement.capabilities.includes(PROMPT_ATTACHMENTS_CAPABILITY);
        sidecarOffersCompact = acknowledgement.capabilities.includes(AGENT_COMPACT_CAPABILITY);
        sidecarOffersSessionCommands = acknowledgement.capabilities.includes(SESSION_COMMAND_CAPABILITY);
        leaseControlsNegotiated = acknowledgement.capabilities.includes(LEASE_RENEW_CAPABILITY);
        joinRoleNegotiated = acknowledgement.capabilities.includes(JOIN_ANSWER_ROLE_CAPABILITY);
        source.setNegotiatedVersion(negotiatedProtocolVersion, acknowledgement.capabilities);
        const subscribed = send(JSON.stringify(subscribe));
        if (subscribed) {
          fleetSubscribed?.(acknowledgement.capabilities.includes(TRANSPORT_DROP_CAPABILITY));
          // A new connection may reach a sidecar restarted with another config, so every corpus answer
          // is asked again: the same host keeps its rows meanwhile, any other clears them (CAI-2060).
          corpusStore.acknowledgeHost(acknowledgement.nodeId);
          if (source.acknowledgeHost(acknowledgement.nodeId)) {
            railGroups?.display.clear();
            terminals.client.display?.clear();
            operatorAsks.client.display.clear();
          }
          onNodeIdChange(acknowledgement.nodeId);
          authenticatedSocket = true;
          wakeCheck = () => wakeProbe.start(() => closeForReconnect(true));
          approvalNodeId = acknowledgement.nodeId;
          opaquePreHelloGate.authenticated();
          clearAccessRefusal();
          source.setTransportState("live");
          usage.connect();
          trackedWork.connect(acknowledgement.nodeId, acknowledgement.capabilities.includes(TRACKED_WORK_SLICES_CAPABILITY));
          glossary.connect();
          if (acknowledgement.capabilities.includes(RAIL_GROUPS_CAPABILITY)) railGroups?.connect(payload => refs.sendRef.current(payload));
          operatorAsks.connect();
          stuckStarts.connect();
          agentRestarts.connect();
          terminals.connect();
          machineUpdates.connect();
          agentRoles.connect();
          fleetHealth.connect(acknowledgement.nodeId);
        }
        return subscribed;
      },
      closeForReconnect,
      onFailure: handleHelloFailure,
    });
    helloExchange = nextHelloExchange;
    nextHelloExchange.start();
  };

  const handleSocketTransportFailure = (error: unknown): void => {
    const failure = classifyClientHelloTransportFailure(error);
    if (!authenticatedSocket) {
      if (failure.type === "transport-failed" && isOpaqueTransportFailure(error)) {
        if (opaquePreHelloGate.recordOpaqueFailure()) {
          return;
        }
      } else {
        opaquePreHelloGate.reset();
      }
    }
    if (helloExchange !== null && helloExchange.fail(failure)) {
      return;
    }
    handleHelloFailure(failure);
  };

  function markTerminalInputNotSent(requestId: string): void {
    const key = terminalInputRequests.get(requestId);
    terminalInputRequests.delete(requestId);
    if (key !== undefined) {
      keyboardStore.markInputDropped(key, NOT_SENT_NOTICE);
    }
  }

  // A takeover grant carries its input's request id too, so only replies settle the input.
  const settleTerminalInput = (message: ServerMessage): void => {
    if (message.type === "error" && message.requestId !== undefined) {
      markTerminalInputNotSent(message.requestId);
    } else if (message.type === "keys.accepted" || message.type === "input.accepted") {
      terminalInputRequests.delete(message.requestId);
    }
  };

  const receiveLeaseMessage = (message: ServerMessage): boolean => {
    if (message.type === "error" && message.requestId !== undefined) {
      return leaseStore.refuseRequest(message.requestId);
    }
    if (!isLeaseMessage(message)) {
      return false;
    }
    leaseStore.receive(message);
    return true;
  };

  // Lease membership follows the board's own rows (CAI-2220). A departure ends its keys before the
  // board hears of it, so no renewal fires afterward. A state lists only the row it produced, so one
  // the board rejects or buffers lists nothing; a live status lists the rows the board retains.
  const observeDeparture = (message: ServerMessage): void => {
    if (message.type === "agent.gone" && message.nodeId !== undefined) {
      leaseStore.observeDeparted(message.nodeId, message.occurrenceId, message.sessionId);
    }
  };
  const forgetDepartedStops = (message: ServerMessage): void => {
    if ((message.type !== "agent.feed.status" && message.type !== "agent.gone") || message.nodeId === undefined) return;
    for (const requestId of keyboardStore.forgetDepartedStops(source.snapshot(), message.nodeId)) {
      terminalInputRequests.delete(requestId);
    }
  };
  const observeAcceptedListing = (message: ServerMessage): void => {
    const listsWholeMachine = message.type === "agent.feed.status" && message.status === "feed-available";
    if ((message.type !== "agent.state" && !listsWholeMachine) || message.nodeId === undefined) {
      return;
    }
    const nodeId = message.nodeId;
    for (const agent of source.snapshot().agents) {
      const accepted = agent.machine === nodeId
        && agent.liveness !== "pending"
        && (listsWholeMachine || (message.type === "agent.state"
          && agent.id === message.agentId
          && agent.occurrenceId === message.occurrenceId
          && agent.sessionId === message.sessionId));
      if (!accepted || agent.occurrenceId === undefined) {
        continue;
      }
      leaseStore.observeListed(
        agent.sessionId === null
          ? occurrenceLeaseKey(nodeId, agent.occurrenceId)
          : { nodeId, sessionId: agent.sessionId },
        agent.occurrenceId,
      );
    }
  };

  const receiveRequestReply = (message: ServerMessage): boolean => stuckStarts.receive(message) || agentRestarts.receive(message) || operatorAsks.receive(message)
    || terminals.receive(message)
    || machineUpdates.receive(message)
    || agentRoles.receive(message)
    || (authenticatedSocket && railGroups?.receive(message) === true)
    || answerStore.receive(message)
    || directoryStore.receive(message)
    || paneRecentStore.receive(message)
    || pastConversationsStore.receive(message)
    || directoryResolveStore.receive(message)
    || chatTranscriptStore.receive(message);

  const receiveSpawnReply = (message: ServerMessage): boolean => {
    if (!spawnStore.receive(message)) return false;
    const spawned = "requestId" in message && message.requestId !== undefined
      ? spawnStore.get(message.requestId)?.spawnedAgent : undefined;
    if (spawned !== undefined) {
      source.registerPendingAgent(spawned);
      claimLease(spawned.sessionId === null
        ? occurrenceLeaseKey(spawned.nodeId, spawned.occurrenceId, spawned.agentId)
        : { nodeId: spawned.nodeId, sessionId: spawned.sessionId });
    }
    return true;
  };

  function receiveApprovalMessage(message: ServerMessage): boolean {
    if (!authenticatedSocket) return false;
    if (publishApproval.receive(message)) return true;
    if (paneSize.receive(message)) return true;
    if (message.type === "agent.feed.status" && message.nodeId !== undefined && message.nodeId === approvalNodeId) {
      const { nodeId, corpusApprovalEpoch } = message;
      publishApproval.observe(message.status === "feed-available" && corpusApprovalEpoch !== undefined
        ? { nodeId, controlEpoch: corpusApprovalEpoch } : undefined);
    }
    return false;
  }

  function receiveMachineNameReply(message: ServerMessage): boolean {
    const saved = message.type === "fleet.machine.name.saved";
    if (!saved && (message.type !== "error" || !message.requestId?.startsWith("web-machine-name-"))) return false;
    if (message.requestId !== undefined) {
      const settle = pendingMachineNameSaves.get(message.requestId);
      pendingMachineNameSaves.delete(message.requestId);
      settle?.(saved);
    }
    if (!saved) toast.error("Could not save name");
    return true;
  }

  /** Readers that bound a reply by its raw text take it before the full frame parse. */
  const receiveCappedReply = (frame: unknown, text: unknown): boolean =>
    wakeProbe.receive(frame)
    || (typeof text === "string" && (usage.receive(frame, text) || trackedWork.receive(frame, text) || glossary.receive(frame, text)));

  const receiveTransportReportReply = (frame: unknown, hostAnswered?: () => void): boolean => {
    if (!isTransportReportReply(frame)) return false;
    protectReporting(() => {
      const reply = parseDecodedServerMessageFrame(frame, negotiatedProtocolVersion);
      hostAnswered?.();
      transportReporter.receive(reply);
    });
    return true;
  };

  const readUnconsumedMessage = (text: unknown, hostAnswered?: () => void): ServerMessage | undefined => {
    const frame = decodeServerMessageFrame(text);
    if (receiveTransportReportReply(frame, hostAnswered)) return undefined;
    if (authenticatedSocket && (receiveCappedReply(frame, text) || fleetHealth.receive(frame, negotiatedProtocolVersion))) {
      hostAnswered?.();
      return undefined;
    }
    const message = parseDecodedServerMessageFrame(frame, negotiatedProtocolVersion);
    if ("requestId" in message && message.requestId !== undefined) hostAnswered?.();
    return message;
  };

  const handleSocketMessage: NonNullable<AgentSocketCallbacks["onMessage"]> = (event, hostAnswered): void => {
    try {
      const message = readUnconsumedMessage(event.data, hostAnswered);
      if (message === undefined) return;
      if (helloExchange?.handleMessage(message) === true || receiveMachineNameReply(message) || receiveApprovalMessage(message) || receiveCompact(message) || receiveSessionCommand(message) || receiveLineClear(message)) return;
      const listingTransportSettled = listingTransport.receive(message, true);
      let corpusMessageReceived = false;
      try {
        corpusMessageReceived = corpusStore.receive(message);
      } finally {
        if (listingTransportSettled) listingTransport.flush();
      }
      if (corpusMessageReceived || inboxStore.receive(message)) {
        return;
      }
      if (message.type === "transcript.page" && chatTranscriptStore.acceptsPage(message)) sendStore.receivePage(message);
      if (receiveRequestReply(message)) {
        return;
      }
      settleTerminalInput(message);
      const keyboardMessageReceived = keyboardStore.receive(message);
      const sendMessageReceived = sendStore.receive(message);
      if (keyboardMessageReceived || sendMessageReceived) {
        return;
      }
      if (receiveSpawnReply(message)) return;
      // A departure settles the kill and still belongs to the board, so this call
      // reports it as unconsumed and the frame carries on to the fleet source.
      if (killStore.receive(message) || forgetStore.receive(message) || renameStore.receive(message) || parentStore.receive(message) || restartStore.receive(message)) {
        return;
      }
      if (receiveLeaseMessage(message)) {
        return;
      }
      if (message.type === "agent.feed.status" && message.nodeId !== undefined) {
        corpusStore.observeInboxAdvertiser(message.nodeId, advertisesCorpusInbox(message));
        updateSessionCommandAvailability(message, message.nodeId);
      }
      observeDeparture(message);
      source.receive(withNegotiatedAttachments(message, sidecarOffersAttachments));
      for (const row of source.snapshot().agents) parentStore.confirmFromFeed(row, source.snapshot().agents);
      observeAcceptedListing(message);
      forgetDepartedStops(message);
      if (message.type === "agent.feed.status") {
        // The sidecar replays held leases before the roster and sends status last, so this frame
        // is the subscription saying the replay, and the rows the board held back for it, are in.
        leaseStore.endRosterReplay();
      }
    } catch (error: unknown) {
      const malformedAckFailure: ClientHelloFailure = {
        type: "malformed-ack",
        error: asError(error),
      };
      if (helloExchange?.fail(malformedAckFailure) === true) {
        return;
      }
      source.reportProtocolError(redactError(error));
    }
  };

  // Close and dispose both end the connection, and no answer comes after either.
  const endConnection = (): void => {
    keyboardStore.markStopsUnconfirmed();
    wakeProbe.reset();
    wakeCheck = undefined;
    for (const settle of pendingMachineNameSaves.values()) settle(false);
    pendingMachineNameSaves.clear();
    publishApproval.disconnect();
    approvalNodeId = undefined;
    usage.disconnect();
    trackedWork.disconnect();
    glossary.disconnect();
    railGroups?.disconnect();
    operatorAsks.disconnect();
    stuckStarts.disconnect();
    agentRestarts.disconnect();
    terminals.disconnect();
    machineUpdates.disconnect();
    agentRoles.disconnect();
    fleetHealth.disconnect();
    listingTransport.closeEpoch();
    for (const requestId of [...terminalInputRequests.keys()]) {
      markTerminalInputNotSent(requestId);
    }
    pendingOccurrenceKeys.clear();
    for (const settle of pendingCompacts.values()) settle(UNKNOWN_COMPACT);
    for (const settle of pendingSessionCommands.values()) settle(UNKNOWN_SESSION_COMMAND);
    for (const settle of pendingLineClears.values()) settle(UNCONFIRMED_CLEAR);
    for (const settle of pendingCancels.values()) settle(UNCONFIRMED_CANCEL);
  };

  const handleSocketClose: NonNullable<AgentSocketCallbacks["onClose"]> = (event): void => {
    if (event?.code === 1008 && event.reason === "signed-out") {
      void refs.probeReachabilityRef?.current().catch((error: unknown) => {
        console.warn("Could not check the ended sign-in", error);
      });
    }
    endConnection();
    corpusStore.markConnectionLost();
    inboxStore.markConnectionLost();
    helloExchange?.cancel();
    helloExchange = null;
    authenticatedSocket = false;
    negotiatedProtocolVersion = undefined;
    sidecarOffersAttachments = false;
    sidecarOffersCompact = false;
    sidecarOffersSessionCommands = false;
    leaseControlsNegotiated = false;
    joinRoleNegotiated = false;
    const markLost = shouldMarkConnectionLost();
    if (markLost) {
      leaseStore.endResumeSettling();
      leaseStore.markConnectionLost();
    }
    const signedOut = event?.code === 1008 && event.reason === "signed-out";
    if (signedOut || (markLost && helloFailure === null)) source.markTransportUnavailable(!signedOut);
    else source.setNegotiatedVersion(undefined);
    onNodeIdChange(undefined);
    if (!markLost) {
      return;
    }
    sendStore.markConnectionLost();
    spawnStore.markConnectionLost();
    killStore.markConnectionLost();
    forgetStore.markConnectionLost();
    renameStore.markConnectionLost();
    parentStore.markConnectionLost();
    restartStore.markConnectionLost();
    answerStore.markConnectionLost();
    directoryStore.markConnectionLost();
    directoryResolveStore.markConnectionLost();
    paneRecentStore.markConnectionLost();
    pastConversationsStore.markConnectionLost();
    chatTranscriptStore.markConnectionLost();
    keyboardStore.reset();
    if (helloFailure !== null) {
      const transportState = isUnauthenticatedFailure(helloFailure.type)
        ? "unauthenticated"
        : "down";
      const terminalFailure = isUnauthenticatedFailure(helloFailure.type) || helloFailure.type === "version-mismatch";
      source.setTransportState(
        transportState,
        redactTransportDiagnostic(helloFailure.error.message, getToken()),
        terminalFailure ? { clearUpdate: true } : undefined,
      );
      return;
    }
  };

  const handleSocketDispose: NonNullable<AgentSocketCallbacks["onDispose"]> = (): void => {
    opaquePreHelloGate.reset();
    endConnection();
    corpusStore.cancelListingWork("connection disposed while reading the corpus");
  };

  const sendLeaseRequest = (key: LeaseKey, message: LeaseClaimMessage | LeaseRenewMessage | LeaseReleaseMessage): boolean => {
    try {
      if (refs.sendRef.current(JSON.stringify(message))) return true;
    } catch {
      // Restore the last reading if the request could not be sent.
    }
    leaseStore.cancelRequest(key, message.requestId);
    return false;
  };

  const leaseTarget = (key: LeaseKey) => key.occurrenceId === undefined
    ? { nodeId: key.nodeId, sessionId: key.sessionId }
    : { nodeId: key.nodeId, occurrenceId: key.occurrenceId };

  const claimLease = (key: LeaseKey): boolean => {
    const requestId = createClientRequestId("lease-claim");
    const currentLease = leaseStore.get(key);
    const began = currentLease.kind === "yours"
      ? leaseStore.beginRenewal(key, requestId, currentLease.epoch)
      : leaseStore.beginClaim(key, requestId);
    return began && sendLeaseRequest(key, { type: "lease.claim", requestId, ...leaseTarget(key) });
  };

  const renewLease = (key: LeaseKey, epoch: number): boolean => {
    if (!leaseControlsNegotiated) return false;
    const requestId = createClientRequestId("lease-renew");
    return leaseStore.beginRenewal(key, requestId, epoch)
      && sendLeaseRequest(key, { type: "lease.renew", requestId, ...leaseTarget(key), epoch });
  };

  const releaseLease = (key: LeaseKey, epoch: number): boolean => {
    if (!leaseControlsNegotiated) return false;
    const requestId = createClientRequestId("lease-release");
    return leaseStore.beginRelease(key, requestId, epoch)
      && sendLeaseRequest(key, { type: "lease.release", requestId, ...leaseTarget(key), epoch });
  };

  const refusesOccurrenceTarget = (key: SendKey): boolean => {
    if (key.targetOccurrenceId === undefined || occurrenceTargetAvailable(negotiatedProtocolVersion)) {
      return false;
    }
    keyboardStore.markRefused(key, OCCURRENCE_TARGET_REFUSAL);
    return true;
  };

  const takeoverAvailable = (): boolean => takeoverInputAvailable(negotiatedProtocolVersion);
  const inputTakesOver = (key: LeaseKey): boolean => {
    if (!takeoverAvailable()) return false;
    const kind = leaseStore.get(key).kind;
    return !leaseControlsNegotiated || (kind !== "yours" && kind !== "release-pending");
  };
  const sessionCommandsAvailable = (nodeId: string): boolean => authenticatedSocket && sidecarOffersSessionCommands
    && sessionCommandMachines.has(nodeId);

  function updateSessionCommandAvailability(message: AgentFeedStatusMessage, nodeId: string): void {
    if (message.status === "feed-available" && message.sessionCommands === true) sessionCommandMachines.add(nodeId);
    else sessionCommandMachines.delete(nodeId);
  }

  function receiveCompact(message: ServerMessage): boolean {
    if (message.type !== "agent.compact.result" && message.type !== "error") return false;
    const settle = message.requestId === undefined ? undefined : pendingCompacts.get(message.requestId);
    if (settle === undefined) return false;
    if (message.type === "error") settle({ outcome: "refused", reason: message.message });
    else if (message.outcome === "accepted") settle({ outcome: "accepted" });
    else settle({ outcome: "refused", reason: message.reason ?? "Compact refused" });
    return true;
  }

  const compact: CompactTransport = {
    available: () => authenticatedSocket && sidecarOffersCompact,
    request(target, step) {
      if (!compact.available()) return Promise.resolve({ outcome: "refused", reason: "Compact unavailable" });
      const requestId = createClientRequestId("compact");
      const message: AgentCompactRequestMessage = { type: "agent.compact.request", requestId, ...target, step };
      return new Promise((resolve) => {
        const settle = (reply: CompactReply) => {
          clearTimeout(timer);
          pendingCompacts.delete(requestId);
          resolve(reply);
        };
        const timer = setTimeout(() => settle(UNKNOWN_COMPACT), SESSION_COMMAND_REPLY_WAIT_MS);
        pendingCompacts.set(requestId, settle);
        try {
          if (refs.sendRef.current(JSON.stringify(message))) return;
        } catch (error: unknown) {
          source.reportProtocolError(redactError(error));
        }
        settle(UNKNOWN_COMPACT);
      });
    },
  };

  function receiveSessionCommand(message: ServerMessage): boolean {
    if (message.type !== "error" && message.type !== "prompt.delivered") return false;
    const settle = message.requestId === undefined ? undefined : pendingSessionCommands.get(message.requestId);
    if (settle === undefined) return false;
    if (message.type === "prompt.delivered") settle({ outcome: "delivered" });
    else if (message.code === "delivery-unconfirmed") settle(UNKNOWN_SESSION_COMMAND);
    else settle({ outcome: message.code === "session-command-menu-open" ? "menu-open" : "refused", reason: message.message,
      ...(message.inputLine === undefined ? {} : { inputLine: message.inputLine }) });
    return true;
  }

  const sendSessionCommand: UseLiveFleetSourceResult["sendSessionCommand"] = (key, epoch, text) => {
    const takeover = inputTakesOver(key);
    const occurrenceId = key.targetOccurrenceId;
    if (!sessionCommandsAvailable(key.nodeId)) return Promise.resolve({ outcome: "refused", reason: "Not supported" });
    if (occurrenceId === undefined || !inputPermitted(key, epoch, takeover) || !occurrenceTargetAvailable(negotiatedProtocolVersion)) {
      return Promise.resolve({ outcome: "refused", reason: "Agent session changed" });
    }
    if (!isSessionCommandText(text)) return Promise.resolve({ outcome: "refused", reason: "Send one slash command" });
    const requestId = createPromptRequestId();
    const frame = JSON.stringify({ type: "session.prompt", requestId, nodeId: key.nodeId, sessionId: key.sessionId,
      occurrenceId, epoch, prompt: text, sessionCommand: true, ...(takeover ? { takeover: true } : {}) });
    if (!clientFrameFits(frame)) return Promise.resolve({ outcome: "refused", reason: FRAME_TOO_LARGE_TEXT });
    return new Promise((resolve) => {
      const settle = (reply: SessionCommandReply) => {
        clearTimeout(timer);
        pendingSessionCommands.delete(requestId);
        resolve(reply);
      };
      const timer = setTimeout(() => settle(UNKNOWN_SESSION_COMMAND), SESSION_COMMAND_REPLY_WAIT_MS);
      pendingSessionCommands.set(requestId, settle);
      try {
        if (refs.sendRef.current(frame)) return;
      } catch (error: unknown) {
        source.reportProtocolError(redactError(error));
      }
      settle(UNKNOWN_SESSION_COMMAND);
    });
  };

  function receiveLineClear(message: ServerMessage): boolean {
    if (message.type !== "error" && message.type !== "keys.accepted") return false;
    const cancelled = message.requestId === undefined ? undefined : pendingCancels.get(message.requestId);
    if (cancelled !== undefined) {
      if (message.type === "error") cancelled({ failed: message.message });
      else cancelled(message.cancel === undefined || message.inputLine === undefined ? UNCONFIRMED_CANCEL : { cancel: message.cancel, inputLine: message.inputLine });
      return true;
    }
    const settle = message.requestId === undefined ? undefined : pendingLineClears.get(message.requestId);
    if (settle === undefined) return false;
    if (message.type === "error") settle({ failed: message.message });
    else settle(message.inputLine ?? UNCONFIRMED_CLEAR);
    return true;
  }

  const clearInputLine: UseLiveFleetSourceResult["clearInputLine"] = (key, epoch, rows) => {
    const takeover = inputTakesOver(key);
    if (!inputPermitted(key, epoch, takeover) || refusesOccurrenceTarget(key)) return Promise.resolve({ failed: "Not sent" });
    const requestId = createClientRequestId("clear-line");
    const frame = JSON.stringify({ type: "session.keys", requestId, nodeId: key.nodeId, sessionId: key.sessionId,
      ...targetOccurrenceField(key.targetOccurrenceId), epoch, data: "\x15", clearLine: { rows }, ...(takeover ? { takeover: true } : {}) });
    return new Promise((resolve) => {
      const settle = (reply: ClearLineReply) => {
        clearTimeout(timer);
        pendingLineClears.delete(requestId);
        resolve(reply);
      };
      const timer = setTimeout(() => settle(UNCONFIRMED_CLEAR), SESSION_COMMAND_REPLY_WAIT_MS);
      pendingLineClears.set(requestId, settle);
      try {
        if (refs.sendRef.current(frame)) return;
      } catch (error: unknown) {
        source.reportProtocolError(redactError(error));
      }
      settle({ failed: "Not sent" });
    });
  };

  const cancelWaiting: UseLiveFleetSourceResult["cancelWaiting"] = (key, epoch, sendIds) => {
    const takeover = inputTakesOver(key);
    if (!inputPermitted(key, epoch, takeover) || refusesOccurrenceTarget(key)) return Promise.resolve({ failed: "Not sent" });
    const requestId = createClientRequestId("cancel-waiting");
    const frame = JSON.stringify({ type: "session.keys", requestId, nodeId: key.nodeId, sessionId: key.sessionId,
      ...targetOccurrenceField(key.targetOccurrenceId), epoch, data: "\x1b[A", cancelWaiting: { sendIds }, ...(takeover ? { takeover: true } : {}) });
    return new Promise((resolve) => {
      const settle = (reply: CancelReply) => {
        clearTimeout(timer);
        pendingCancels.delete(requestId);
        resolve(reply);
      };
      const timer = setTimeout(() => settle(UNCONFIRMED_CANCEL), CANCEL_REPLY_WAIT_MS);
      pendingCancels.set(requestId, settle);
      try {
        if (refs.sendRef.current(frame)) return;
      } catch (error: unknown) {
        source.reportProtocolError(redactError(error));
      }
      settle({ failed: "Not sent" });
    });
  };

  const effortKeysAvailable = (): boolean => {
    return negotiatedProtocolVersion !== undefined;
  };

  // The operator's own input takes control in the same request, so it needs no hold here. Anything
  // else needs this tab to hold the agent.
  const inputPermitted = (key: LeaseKey, epoch: number, takeover: boolean): boolean => {
    if (takeover) {
      return true;
    }
    const currentLease = leaseStore.get(key);
    return currentLease.kind === "yours" && currentLease.epoch === epoch;
  };

  const sendSessionText = (
    key: SendKey,
    epoch: number,
    text: string,
    kind: SendKind,
    terminalKeystroke = false,
    attachments?: readonly EncodedPromptAttachment[],
    delivery?: PromptDeliveryWay,
  ): boolean => {
    const takeover = inputTakesOver(key);
    if (!inputPermitted(key, epoch, takeover) || refusesOccurrenceTarget(key)) {
      return false;
    }
    // An older sidecar would drop the field and type a prompt naming no image.
    if (attachments !== undefined && (!sidecarOffersAttachments || checkEncodedPromptAttachments(attachments) !== undefined)) {
      return false;
    }

    const requestId = kind === "prompt" ? createPromptRequestId() : createClientRequestId(kind);
    if (!sendStore.begin({
      requestId,
      kind,
      nodeId: key.nodeId,
      sessionId: key.sessionId,
      ...(key.targetOccurrenceId === undefined ? {} : { targetOccurrenceId: key.targetOccurrenceId }),
      text,
      ...(attachments === undefined ? {} : { attachments }),
      ...(delivery === undefined ? {} : { delivery }),
    })) {
      return false;
    }
    const payload = JSON.stringify(buildSessionTextMessage({
      requestId,
      key,
      epoch,
      text,
      kind,
      terminalKeystroke,
      attachments,
      delivery,
      takeover,
    }));
    if (attachments !== undefined && !clientFrameFits(payload)) {
      // Exceeding the sidecar frame limit closes the socket without an error the composer can display.
      sendStore.receive({ type: "error", requestId, code: "validation-failed", message: FRAME_TOO_LARGE_TEXT });
      return true;
    }
    try {
      const sent = refs.sendRef.current(payload);
      if (!sent) {
        sendStore.markRequestUnknown(requestId, "socket was not ready");
      } else if (kind === "input") {
        terminalInputRequests.set(requestId, key);
      }
      return sent;
    } catch {
      sendStore.markRequestUnknown(requestId, "socket send failed");
      return false;
    }
  };

  const sendInput = (key: SendKey, epoch: number, text: string): boolean => {
    keyboardStore.clearRefusals(key);
    return sendSessionText(key, epoch, text, "input");
  };

  const sendPrompt = (
    key: SendKey,
    epoch: number,
    text: string,
    attachments?: readonly EncodedPromptAttachment[],
    delivery?: PromptDeliveryWay,
  ): boolean => sendSessionText(key, epoch, text, "prompt", false, attachments, delivery);

  const sendKeys: UseLiveFleetSourceResult["sendKeys"] = (key, epoch, data, onHeldDelivery, purpose) => {
    if (purpose === "stop") {
      const feed = source.snapshot().feeds.find((candidate) => candidate.machine === key.nodeId);
      if (feed?.guardedStop !== true || key.occurrenceId !== undefined || data !== "\x1b") return false;
      keyboardStore.clearRefusals(key);
      return !refusesOccurrenceTarget(key) && sendKeyFrame(key, epoch, data, undefined, true);
    }
    if (onHeldDelivery !== undefined && !effortKeyPermitted(key, epoch)) {
      return false;
    }
    keyboardStore.clearRefusals(key);
    if (key.occurrenceId === undefined && isPrintableTerminalText(data)) {
      return onHeldDelivery === undefined && sendSessionText(key, epoch, data, "input", true);
    }
    return !refusesOccurrenceTarget(key) && sendKeyFrame(key, epoch, data, onHeldDelivery);
  };

  const effortKeyPermitted = (key: SendKey, epoch: number): boolean => {
    if (!effortKeysAvailable() || key.occurrenceId !== undefined) {
      return false;
    }
    const lease = leaseStore.get(key);
    return lease.kind === "yours" && lease.epoch === epoch && lease.resumePending !== true;
  };

  /**
   * The terminal's answers to the pane's own queries, and mouse reports. They go out only while
   * this tab holds the agent, never take control, and nothing records them.
   */
  const sendTerminalReply = (key: SendKey, epoch: number, data: string): boolean => {
    const currentLease = leaseStore.get(key);
    if (
      currentLease.kind !== "yours"
      || currentLease.epoch !== epoch
      || (key.targetOccurrenceId !== undefined && !occurrenceTargetAvailable(negotiatedProtocolVersion))
    ) {
      return false;
    }
    let message: SessionInputMessage | SessionKeysMessage | OccurrenceKeysMessage;
    if (key.occurrenceId !== undefined) {
      if (key.agentId === undefined || !machineAcceptsOccurrenceKeys(key.nodeId)) {
        return false;
      }
      message = {
        type: "occurrence.keys",
        requestId: createClientRequestId("reply"),
        nodeId: key.nodeId,
        agentId: key.agentId,
        occurrenceId: key.occurrenceId,
        epoch,
        data,
      };
    } else {
      const fields = {
        requestId: createClientRequestId("reply"),
        nodeId: key.nodeId,
        sessionId: key.sessionId,
        ...targetOccurrenceField(key.targetOccurrenceId),
        epoch,
        data,
      };
      message = isPrintableTerminalText(data)
        ? { type: "session.input", ...fields, terminalKeystroke: true }
        : { type: "session.keys", ...fields };
    }
    try {
      return refs.sendRef.current(JSON.stringify(message));
    } catch {
      return false;
    }
  };

  const sendKeyFrame = (key: SendKey, epoch: number, data: string, onHeldDelivery?: KeyboardDeliveryListener, guardedStop = false): boolean => {
    const takeover = onHeldDelivery === undefined && inputTakesOver(key);
    if (!inputPermitted(key, epoch, takeover)) {
      keyboardStore.markRefused(key, "keyboard lease was no longer current");
      return false;
    }

    const requestId = createClientRequestId("keys");
    if (!keyboardStore.begin(requestId, key, onHeldDelivery, guardedStop, guardedStop || data === "\x03")) {
      keyboardStore.markRefused(key, "keyboard request could not be tracked");
      return false;
    }
    const occurrencePrompt = key.occurrenceId !== undefined
      && data.endsWith("\r")
      && data.length > 1;
    if (occurrencePrompt && !sendStore.begin({
      requestId,
      kind: "prompt",
      nodeId: key.nodeId,
      sessionId: key.sessionId,
      occurrenceId: key.occurrenceId,
      text: data.slice(0, -1),
    })) {
      keyboardStore.markRequestRefused(requestId, "starting prompt could not be recorded");
      return false;
    }
    if (key.occurrenceId !== undefined && key.agentId === undefined) {
      keyboardStore.markRequestRefused(requestId, "occurrence keyboard target has no agent identity");
      if (occurrencePrompt) {
        sendStore.markRequestUnknown(requestId, "occurrence keyboard target has no agent identity");
      }
      return false;
    }
    const takeoverField = takeover ? { takeover: true } : {};
    const message: SessionKeysMessage | OccurrenceKeysMessage = key.occurrenceId === undefined
      ? {
          type: "session.keys",
          requestId,
          nodeId: key.nodeId,
          sessionId: key.sessionId,
          ...targetOccurrenceField(key.targetOccurrenceId),
          epoch,
          data,
          ...(onHeldDelivery === undefined ? {} : { effort: true }),
          ...(guardedStop ? { guardedStop: true } : {}),
          ...takeoverField,
        }
      : {
          type: "occurrence.keys",
          requestId,
          nodeId: key.nodeId,
          agentId: key.agentId as string,
          occurrenceId: key.occurrenceId,
          epoch,
          data,
          ...takeoverField,
        };
    if (onHeldDelivery === undefined && !guardedStop) {
      terminalInputRequests.set(requestId, key);
    }
    if (message.type === "occurrence.keys" && !machineAcceptsOccurrenceKeys(key.nodeId)) {
      pendingOccurrenceKeys.set(requestId, { key, epoch, message });
      return true;
    }
    return sendKeyFrameToSocket(message, occurrencePrompt);
  };

  const sendKeyFrameToSocket = (message: SessionKeysMessage | OccurrenceKeysMessage, occurrencePrompt: boolean): boolean => {
    const { requestId } = message;
    try {
      const sent = refs.sendRef.current(JSON.stringify(message));
      if (!sent) {
        terminalInputRequests.delete(requestId);
        keyboardStore.markRequestRefused(requestId, "socket was not ready");
        if (occurrencePrompt) {
          sendStore.markRequestUnknown(requestId, "socket was not ready");
        }
      }
      return sent;
    } catch {
      terminalInputRequests.delete(requestId);
      keyboardStore.markRequestRefused(requestId, "socket send failed");
      if (occurrencePrompt) {
        sendStore.markRequestUnknown(requestId, "socket send failed");
      }
      return false;
    }
  };

  const sendAnswer = (
    key: LeaseKey,
    agentId: string,
    questionId: string,
    epoch: number,
    answer: string,
    freeText = false,
    open = false,
  ): string | null => {
    const takeover = inputTakesOver(key);
    if (!inputPermitted(key, epoch, takeover)) {
      return null;
    }
    if (!inputInferenceAvailable(negotiatedProtocolVersion)) {
      return null;
    }

    const requestId = createClientRequestId("answer");
    if (!answerStore.begin({
      requestId,
      nodeId: key.nodeId,
      sessionId: key.sessionId,
      agentId,
      questionId,
      answer,
    })) {
      return null;
    }

    const message: AgentQuestionAnswerMessage = {
      type: "agent.question.answer",
      requestId,
      nodeId: key.nodeId,
      sessionId: key.sessionId,
      agentId,
      questionId,
      epoch,
      answer,
      ...(freeText ? { freeText: true } : {}),
      ...(open ? { open: true } : {}),
      ...(takeover ? { takeover: true } : {}),
    };
    try {
      const sent = refs.sendRef.current(JSON.stringify(message));
      if (!sent) {
        answerStore.markRequestUnknown(requestId, "socket was not ready");
      }
      return requestId;
    } catch {
      answerStore.markRequestUnknown(requestId, "socket send failed");
      return requestId;
    }
  };

  const spawnAgent = (draft: SpawnDraft, previousRequestId?: string): string | null => {
    const requestId = createClientRequestId("spawn");
    const message = spawnStore.prepareRequest(draft, requestId, previousRequestId);
    if (message === undefined) {
      return null;
    }
    try {
      const sent = refs.sendRef.current(JSON.stringify(message));
      if (!sent) {
        spawnStore.markRequestUnknown(requestId, "socket was not ready");
        return requestId;
      }
      return requestId;
    } catch {
      spawnStore.markRequestUnknown(requestId, "socket send failed");
      return requestId;
    }
  };

  const listDirectory = (nodeId: string, relativePath: string): string | null => {
    const requestId = createClientRequestId("directory");
    directoryStore.begin(requestId, nodeId, relativePath);
    const message: DirectoryListMessage = { type: "directory.list", requestId, nodeId, relativePath };
    try {
      if (!refs.sendRef.current(JSON.stringify(message))) {
        directoryStore.markRequestUnknown(requestId, "socket was not ready");
      }
      return requestId;
    } catch {
      directoryStore.markRequestUnknown(requestId, "socket send failed");
      return requestId;
    }
  };

  const listSessions = (nodeId: string, kind: SessionListKind, workingDirectory: string): string | null => {
    const requestId = createClientRequestId("sessions");
    pastConversationsStore.begin(requestId, nodeId, kind, workingDirectory);
    if (negotiatedProtocolVersion === undefined) {
      pastConversationsStore.markNotSent(requestId, "Not connected");
      return requestId;
    }
    const message: AgentSessionsListMessage = { type: "agent.sessions.list", requestId, nodeId, kind, workingDirectory };
    try {
      if (!refs.sendRef.current(JSON.stringify(message))) {
        pastConversationsStore.markNotSent(requestId, "Not connected");
      }
    } catch {
      pastConversationsStore.markNotSent(requestId, "Not connected");
    }
    return requestId;
  };

  const readPaneRecent = (nodeId: string, paneId: string): string | null => {
    const requestId = createClientRequestId("pane-recent");
    paneRecentStore.begin(requestId, nodeId, paneId);
    const message: PaneRecentReadMessage = { type: "pane.recent.read", requestId, nodeId, paneId };
    try {
      if (!refs.sendRef.current(JSON.stringify(message))) {
        paneRecentStore.markNotSent(requestId, "the socket was not ready");
      }
      return requestId;
    } catch {
      paneRecentStore.markNotSent(requestId, "the socket send failed");
      return requestId;
    }
  };

  const readTranscript = (
    request: TranscriptReadRequest,
    onSettle: (outcome: TranscriptReadOutcome) => void,
  ): string | null => {
    const requestId = createClientRequestId("transcript-read");
    chatTranscriptStore.begin(requestId, request, onSettle);
    const message: TranscriptReadMessage = { type: "transcript.read", requestId, ...request };
    try {
      if (!refs.sendRef.current(JSON.stringify(message))) {
        chatTranscriptStore.markNotSent(requestId, "the socket was not ready");
      }
      return requestId;
    } catch {
      chatTranscriptStore.markNotSent(requestId, "the socket send failed");
      return requestId;
    }
  };

  const readTranscriptItem: NonNullable<ChatTranscriptTransport["readTranscriptItem"]> = (request, onSettle) => {
    const protocolGap = itemReadProtocolGap(negotiatedProtocolVersion);
    if (protocolGap !== null) {
      onSettle({ kind: "unsupported", reason: protocolGap });
      return null;
    }
    const requestId = createClientRequestId("transcript-item-read");
    chatTranscriptStore.beginItem(requestId, request, onSettle);
    const message: TranscriptItemReadMessage = { type: "transcript.item.read", requestId, ...request };
    try {
      if (!refs.sendRef.current(JSON.stringify(message))) {
        chatTranscriptStore.markNotSent(requestId, "the socket was not ready");
      }
      return requestId;
    } catch {
      chatTranscriptStore.markNotSent(requestId, "the socket send failed");
      return requestId;
    }
  };

  const resolveDirectory = (nodeId: string, path: string): string | null => {
    const requestId = createClientRequestId("directory-resolve");
    directoryResolveStore.begin(requestId);
    const message: DirectoryResolveMessage = { type: "directory.resolve", requestId, nodeId, path };
    try {
      if (!refs.sendRef.current(JSON.stringify(message))) {
        directoryResolveStore.markConnectionLost("socket was not ready");
      }
      return requestId;
    } catch {
      directoryResolveStore.markConnectionLost("socket send failed");
      return requestId;
    }
  };

  const killTakeoverAvailable = (): boolean => authenticatedSocket;

  const sendKill = (
    key: LeaseKey,
    epoch: number,
    target: KillSendRequest,
    takeover = false,
  ): boolean => {
    const currentLease = leaseStore.get(key);
    if (takeover ? !killTakeoverAvailable() : currentLease.kind !== "yours" || currentLease.epoch !== epoch) {
      return false;
    }

    const requestId = createClientRequestId("kill");
    const killRequest = {
      nodeId: key.nodeId,
      sessionId: key.sessionId,
      agentId: target.agentId,
      occurrenceId: target.occurrenceId,
      paneId: target.paneId,
    };
    if (!killStore.beginKill({ ...killRequest, requestId, confirmationId: target.confirmationId })) {
      return false;
    }
    const message: AgentKillMessage = {
      type: "agent.kill",
      requestId,
      ...killRequest,
      epoch,
      ...(takeover ? { takeover: true } : {}),
    };
    try {
      const sent = refs.sendRef.current(JSON.stringify(message));
      if (!sent) {
        killStore.markSendFailed(target.occurrenceId, "socket was not ready");
      }
      return sent;
    } catch {
      killStore.markSendFailed(target.occurrenceId, "socket send failed");
      return false;
    }
  };

  const sendForget = (target: ForgetTarget): boolean => {
    const requestId = createClientRequestId("forget");
    if (!forgetStore.begin({ ...target, requestId })) {
      return false;
    }
    const message: AgentForgetMessage = { type: "agent.forget", requestId, ...target };
    try {
      const sent = refs.sendRef.current(JSON.stringify(message));
      if (!sent) {
        forgetStore.markSendFailed(target.agentId, "socket was not ready");
      }
      return sent;
    } catch {
      forgetStore.markSendFailed(target.agentId, "socket send failed");
      return false;
    }
  };

  const sendParent = (target: ParentTarget, epoch: number, parent: ParentChoice): boolean => {
    const requestId = createClientRequestId("parent");
    parentStore.markSending(target.occurrenceId, requestId);
    const message: AgentParentSetMessage = { type: "agent.parent.set", requestId,
      nodeId: target.nodeId, agentId: target.agentId, occurrenceId: target.occurrenceId, epoch, ...parent };
    try {
      const sent = refs.sendRef.current(JSON.stringify(message));
      if (!sent) parentStore.fail(target.occurrenceId, "Assignment failed");
      return sent;
    } catch {
      parentStore.fail(target.occurrenceId, "Assignment failed");
      return false;
    }
  };
  const sendRename = (target: RenameTarget, epoch: number, name: string): boolean => {
    const requestId = createClientRequestId("rename");
    renameStore.markSending(target.occurrenceId, requestId);
    const message: AgentRenameMessage = { type: "agent.rename", requestId, ...target, epoch, name };
    try {
      const sent = refs.sendRef.current(JSON.stringify(message));
      if (!sent) {
        renameStore.fail(target.occurrenceId, "not-sent");
      }
      return sent;
    } catch {
      renameStore.fail(target.occurrenceId, "not-sent");
      return false;
    }
  };

  const restartAvailable = (): boolean =>
    negotiatedProtocolVersion !== undefined;

  const sendRestart = (target: RestartTarget, epoch: number, permissionMode: AgentPermissionMode, forRole?: true, codexSpeed?: CodexSpeed, modelPair?: ModelPair): boolean => {
    if (!restartAvailable()) {
      restartStore.fail(target, "not-connected");
      return false;
    }
    const requestId = createClientRequestId("restart");
    restartStore.markSending(target, requestId);
    const message: AgentRestartMessage | AgentModelRestartMessage | AgentSpeedRestartMessage = modelPair !== undefined
      ? { type: "agent.model.restart", requestId, ...target, epoch, model: modelPair.model, effort: modelPair.effort }
      : codexSpeed === undefined
        ? { type: "agent.restart", requestId, ...target, epoch, permissionMode, ...(forRole === undefined ? {} : { forRole }) }
        : { type: "agent.speed.restart", requestId, ...target, epoch, codexSpeed };
    try {
      const sent = refs.sendRef.current(JSON.stringify(message));
      if (!sent) {
        restartStore.fail(target, "not-sent");
      }
      return sent;
    } catch {
      restartStore.fail(target, "not-sent");
      return false;
    }
  };

  const requestCorpusStatus = (nodeId: string): string | null => {
    const requestId = createClientRequestId("corpus-status");
    corpusStore.beginStatus(requestId, nodeId);
    const message: CorpusStatusMessage = { type: "corpus.status", requestId, nodeId };
    try {
      if (!refs.sendRef.current(JSON.stringify(message))) {
        corpusStore.markRequestUnknown(requestId, "socket was not ready");
      }
      return requestId;
    } catch {
      corpusStore.markRequestUnknown(requestId, "socket send failed");
      return requestId;
    }
  };

  const createListingIntent = (
    kind: CorpusListingTransportIntent["kind"],
    requestId: string,
    generationId: string,
    nodeId: string,
    prefix: string,
    depth: number,
    cursor: string | undefined,
    payload: string,
    prepare?: () => void,
  ): CorpusListingTransportIntent => {
    let registered = false;
    return {
      requestId,
      generationId,
      kind,
      prefix,
      ...(cursor === undefined ? {} : { cursor }),
      payload,
      ...(prepare === undefined ? {} : { prepare }),
      register: () => {
        registered = kind === "documents"
          ? corpusStore.beginListing(requestId, nodeId, prefix, depth, generationId, cursor)
          : corpusStore.beginPrefixListing(requestId, nodeId, prefix, depth, generationId, cursor);
        return registered;
      },
      isCurrent: () => corpusStore.isListingGenerationCurrent(nodeId, generationId)
        && (!registered || corpusStore.isListingRequestCurrent(requestId)),
      markSendFailed: (reason) => {
        corpusStore.markRequestUnknown(requestId, reason);
      },
    };
  };

  const requestCorpusListing = (
    nodeId: string,
    prefix = "",
    depth = 0,
    cursor?: string,
  ): string | null => {
    const requestId = createClientRequestId("corpus-list");
    const message: CorpusListMessage = {
      type: "corpus.list",
      requestId,
      nodeId,
      ...(prefix.length === 0 ? {} : { prefix }),
      ...(cursor === undefined ? {} : { cursor }),
      limit: 500,
    };
    if (depth === 0 && cursor === undefined) {
      return listingTransport.replaceRoot(createListingIntent(
        "documents",
        requestId,
        requestId,
        nodeId,
        prefix,
        depth,
        undefined,
        JSON.stringify(message),
        () => corpusStore.prepareListing(requestId, nodeId),
      ));
    }
    const generationId = corpusStore.getListingGeneration(nodeId);
    if (generationId === undefined) return null;
    return listingTransport.enqueue(createListingIntent(
      "documents",
      requestId,
      generationId,
      nodeId,
      prefix,
      depth,
      cursor,
      JSON.stringify(message),
    ));
  };

  const requestCorpusPrefixes = (
    nodeId: string,
    prefix = "",
    depth = 0,
    cursor?: string,
    priority: "initial-prefix" | "normal" = "normal",
  ): string | null => {
    const requestId = createClientRequestId("corpus-prefixes");
    const generationId = corpusStore.getListingGeneration(nodeId);
    if (generationId === undefined) return null;
    const message: CorpusPrefixesMessage = {
      type: "corpus.prefixes",
      requestId,
      nodeId,
      ...(prefix.length === 0 ? {} : { prefix }),
      ...(cursor === undefined ? {} : { cursor }),
      limit: 500,
    };
    const intent = createListingIntent(
      "prefixes",
      requestId,
      generationId,
      nodeId,
      prefix,
      depth,
      cursor,
      JSON.stringify(message),
    );
    return priority === "initial-prefix"
      ? listingTransport.enqueueNext(intent)
      : listingTransport.enqueue(intent);
  };

  corpusStore.configureListingRequests(requestCorpusListing, requestCorpusPrefixes);

  const readCorpus = (nodeId: string, relativePath: string): string | null => {
    const requestId = createClientRequestId("corpus-read");
    corpusStore.beginDocument(requestId, nodeId, relativePath);
    const message: CorpusReadMessage = {
      type: "corpus.read",
      requestId,
      nodeId,
      relativePath,
    };
    try {
      if (!refs.sendRef.current(JSON.stringify(message))) {
        corpusStore.markRequestUnknown(requestId, "socket was not ready");
      }
      return requestId;
    } catch {
      corpusStore.markRequestUnknown(requestId, "socket send failed");
      return requestId;
    }
  };

  const cancelCorpus = (nodeId: string, requestId: string): void => {
    const message: CorpusCancelMessage = {
      type: "corpus.cancel",
      requestId,
      nodeId,
    };
    try {
      refs.sendRef.current(JSON.stringify(message));
    } catch {
      corpusStore.markRequestUnknown(requestId, "corpus read cancelled");
      return;
    }
    corpusStore.markRequestUnknown(requestId, "corpus read cancelled");
  };

  const sendInboxRequest = (requestId: string, message: CorpusInboxMessage | CorpusPromoteMessage | CorpusDiscardMessage): void => {
    try {
      if (!refs.sendRef.current(JSON.stringify(message))) {
        inboxStore.markRequestUnknown(requestId, "socket was not ready");
      }
    } catch {
      inboxStore.markRequestUnknown(requestId, "socket send failed");
    }
  };

  const requestInbox = (nodeId: string): string | null => {
    const requestId = createClientRequestId("corpus-inbox");
    inboxStore.beginListing(requestId, nodeId);
    sendInboxRequest(requestId, { type: "corpus.inbox", requestId, nodeId });
    return requestId;
  };

  const promoteInbox = (
    nodeId: string,
    stagedRelativePath: string,
    options: CorpusPromoteOptions,
  ): Promise<CorpusInboxActionOutcome> => {
    const requestId = createClientRequestId("corpus-promote");
    const outcome = inboxStore.beginAction(requestId, "promote", stagedRelativePath);
    sendInboxRequest(requestId, {
      type: "corpus.promote",
      requestId,
      nodeId,
      stagedRelativePath,
      ...(options.allowWipe === undefined ? {} : { allowWipe: options.allowWipe }),
    });
    return outcome;
  };

  const discardInbox = (nodeId: string, stagedRelativePath: string): Promise<CorpusInboxActionOutcome> => {
    const requestId = createClientRequestId("corpus-discard");
    const outcome = inboxStore.beginAction(requestId, "discard", stagedRelativePath);
    sendInboxRequest(requestId, { type: "corpus.discard", requestId, nodeId, stagedRelativePath });
    return outcome;
  };

  const answerJoin = (joinRequestId: string, decision: "approve" | "deny"): boolean => {
    if (!authenticatedSocket) return false;
    const requestId = createClientRequestId("join-answer");
    if (!source.beginJoinAnswer(joinRequestId, requestId)) return false;
    const message: FleetJoinAnswerMessage = {
      type: "fleet.join.answer", requestId, joinRequestId, decision,
      ...(decision === "approve" && joinRoleNegotiated ? { role: "member" } : {}),
    };
    try {
      if (refs.sendRef.current(JSON.stringify(message))) return true;
    } catch {
      source.failJoinAnswer(joinRequestId);
      return false;
    }
    source.failJoinAnswer(joinRequestId);
    return false;
  };

  return {
    answerJoin,
    usage: usage.reader,
    trackedWork: trackedWork.reader,
    glossary: glossary.source,
    operatorAsks: operatorAsks.client,
    terminals: terminals.client,
    machineUpdates: machineUpdates.client,
    stuckStarts,
    agentRestarts,
    agentRoles: agentRoles.client,
    saveMachineName(nodeId, name, settled) {
      const requestId = createClientRequestId("machine-name");
      const message: FleetMachineNameSetMessage = { type: "fleet.machine.name.set", requestId, nodeId, name };
      if (settled !== undefined) pendingMachineNameSaves.set(requestId, settled);
      if (!authenticatedSocket || !refs.sendRef.current(JSON.stringify(message))) {
        pendingMachineNameSaves.delete(requestId);
        settled?.(false);
        toast.error("Could not save name");
      }
    },
    fleetHealth: fleetHealth.reader,
    publishApproval: publishApproval.control,
    callbacks: {
      onOpen: handleSocketOpen,
      onMessage: handleSocketMessage,
      onError: handleSocketTransportFailure,
      onConnectionFailure: handleSocketTransportFailure,
      onClose: handleSocketClose,
      onDispose: handleSocketDispose,
      onIntentionalClose: () => {
        wakeProbe.reset();
        wakeCheck = undefined;
        opaquePreHelloGate.reset();
      },
    },
    hasFailure: () => helloFailure !== null,
    checkOnWake: () => wakeCheck?.(),
    claimLease,
    renewLease,
    releaseLease,
    sendInput,
    sendKeys,
    sendTerminalReply,
    takeoverAvailable,
    effortKeysAvailable,
    compact,
    sessionCommandsAvailable,
    sendSessionCommand,
    clearInputLine,
    cancelWaiting,
    sendPrompt,
    attachmentsNegotiated: () => sidecarOffersAttachments,
    sendAnswer,
    spawnAgent,
    listDirectory,
    resolveDirectory,
    listSessions,
    readPaneRecent,
    readTranscript,
    readTranscriptItem,
    sendKill,
    killTakeoverAvailable,
    sendForget,
    sendRename,
    sendPaneSize: paneSize.press,
    sendParent,
    sendRestart,
    restartAvailable,
    requestCorpusStatus,
    requestCorpusListing,
    requestCorpusPrefixes,
    readCorpus,
    cancelCorpus,
    requestInbox,
    promoteInbox,
    discardInbox,
  };
}

export function useLiveFleetSource(
  auth: LiveFleetAuth,
  railGroups?: RailGroupsSocketClient,
): UseLiveFleetSourceResult {
  const tokenRef = useRef<string | undefined>(undefined);
  tokenRef.current = auth.localSignIn ?? auth.token;
  const [nodeId, setNodeId] = useState<string | undefined>();
  const suppressConnectionLossRef = useRef(false);
  const source = useMemo(() => new LiveFleetSource({
    requireInputInference: true,
    onProtocolError: (error) => {
      console.error(
        "Fleet feed message rejected",
        redactTransportDiagnostic(error.message, tokenRef.current),
      );
    },
  }), []);
  const leaseStore = useMemo(() => new LeaseStateStore({
    onProtocolError: (error) => {
      console.error(
        "Lease message rejected",
        redactTransportDiagnostic(error.message, tokenRef.current),
      );
    },
  }), []);
  const sendStore = useMemo(() => new SendStateStore({
    onProtocolError: (error) => {
      console.error(
        "Send message rejected",
        redactTransportDiagnostic(error.message, tokenRef.current),
      );
    },
  }), []);
  const keyboardStore = useMemo(() => new KeyboardStateStore(), []);
  const spawnStore = useMemo(() => new SpawnStateStore({
    onProtocolError: (error) => {
      console.error(
        "Spawn message rejected",
        redactTransportDiagnostic(error.message, tokenRef.current),
      );
    },
  }), []);
  const killStore = useMemo(() => new KillStateStore({
    onProtocolError: (error) => {
      console.error(
        "Kill message rejected",
        redactTransportDiagnostic(error.message, tokenRef.current),
      );
    },
  }), []);
  const answerStore = useMemo(() => new AnswerStateStore({
    onProtocolError: (error) => {
      console.error(
        "Answer message rejected",
        redactTransportDiagnostic(error.message, tokenRef.current),
      );
    },
  }), []);
  const directoryStore = useMemo(() => new DirectoryListingStore(), []);
  const directoryResolveStore = useMemo(() => new DirectoryResolveStore(), []);
  const corpusStore = useMemo(() => new CorpusStateStore(), []);
  useEffect(() => () => corpusStore.cancelListingWork(), [corpusStore]);
  const forgetStore = useMemo(() => new ForgetStateStore(), []);
  const renameStore = useMemo(() => new RenameStateStore(), []);
  const parentStore = useMemo(() => new ParentStateStore(), []);
  const restartStore = useMemo(() => new RestartStateStore(), []);
  const inboxStore = useMemo(() => new CorpusInboxStore(), []);
  const paneRecentStore = useMemo(() => new PaneRecentStore(), []);
  const pastConversationsStore = useMemo(() => new PastConversationsStore(), []);
  const chatTranscriptStore = useMemo(() => new ChatTranscriptStore(), []);
  const sendRef = useRef<(payload: string) => boolean>(() => false);
  const closeForReconnectRef = useRef<() => void>(() => undefined);
  const closeRef = useRef<() => void>(() => undefined);
  const socketUrl = resolveSidecarWebSocketUrl();
  const { signInExpiry, checkSignIn } = auth;
  const probeReachabilityRef = useRef<() => Promise<SidecarReachability>>(async () => (await probeSidecarReachability(socketUrl)).reading);
  probeReachabilityRef.current = checkSignIn ?? (async () => {
    const { reading } = await probeSidecarReachability(socketUrl, undefined, undefined, signInExpiry !== undefined);
    if (reading === "sign-in-expired") source.clearUpdateNotice();
    return reading;
  });
  const bridge = useMemo(() => createLiveFleetSocketBridge(source, {
    ...(railGroups === undefined ? {} : { railGroups }),
    sendRef,
    closeForReconnectRef,
    closeRef,
    probeReachabilityRef,
    signInExpiry,
  }, leaseStore, () => tokenRef.current, () => !suppressConnectionLossRef.current, () => {
    suppressConnectionLossRef.current = false;
  }, sendStore, spawnStore, killStore, answerStore, directoryStore, keyboardStore, corpusStore, setNodeId, directoryResolveStore, forgetStore, inboxStore, paneRecentStore, chatTranscriptStore, renameStore, pastConversationsStore, restartStore, parentStore), [parentStore, answerStore, chatTranscriptStore, corpusStore, directoryResolveStore, directoryStore, forgetStore, inboxStore, keyboardStore, killStore, leaseStore, paneRecentStore, pastConversationsStore, railGroups, renameStore, restartStore, sendStore, setNodeId, signInExpiry, source, spawnStore]);
  const stuckStartsAvailable = useSyncExternalStore(bridge.stuckStarts.subscribe, bridge.stuckStarts.available);
  const agentRestartsAvailable = useSyncExternalStore(bridge.agentRestarts.subscribe, bridge.agentRestarts.available);
  const socketProtocols = useMemo(
    () => createSidecarSocketProtocols(auth.token, auth.localSignIn),
    [auth.localSignIn, auth.token],
  );
  const {
    status: socketStatus,
    send: socketSend,
    close: socketClose,
    closeForReconnect: socketCloseForReconnect,
    recoverOnWake,
  } = useAgentSocket({
    url: socketUrl,
    token: auth.token,
    credentialless: auth.accessSession === true || auth.localSignIn !== undefined,
    protocols: socketProtocols,
    callbacks: bridge.callbacks,
    reportTransport: "fleet",
  });
  closeRef.current = socketClose;

  useEffect(() => listenForPageWake(() => recoverOnWake(bridge.checkOnWake)), [bridge, recoverOnWake]);

  useEffect(() => {
    sendRef.current = socketSend;
    closeForReconnectRef.current = socketCloseForReconnect;
  }, [socketCloseForReconnect, socketSend]);

  const close = useCallback((): void => {
    suppressConnectionLossRef.current = true;
    setNodeId(undefined);
    // Sign-out closes the socket here, so no chat read from this session can settle after it.
    chatTranscriptStore.reset();
    socketClose();
  }, [chatTranscriptStore, setNodeId, socketClose]);
  const chatTranscript = useMemo<ChatTranscriptTransport>(() => ({
    store: chatTranscriptStore,
    readTranscript: bridge.readTranscript,
    readTranscriptItem: bridge.readTranscriptItem,
  }), [bridge, chatTranscriptStore]);

  useEffect(() => {
    if (bridge.hasFailure()) {
      return;
    }
    const transportState = transportStateForSocketStatus(socketStatus);
    if (transportState === "unauthenticated") {
      rememberAccessRefusal();
    } else if (transportState === "live") {
      clearAccessRefusal();
    }
    source.setTransportState(transportState);
  }, [bridge, socketStatus, source]);

  return {
    source,
    usage: bridge.usage,
    trackedWork: bridge.trackedWork,
    glossary: bridge.glossary,
    operatorAsks: bridge.operatorAsks,
    terminals: bridge.terminals,
    machineUpdates: bridge.machineUpdates,
    saveMachineName: bridge.saveMachineName,
    stuckStarts: stuckStartsAvailable ? bridge.stuckStarts.request : undefined,
    agentRestarts: agentRestartsAvailable ? bridge.agentRestarts.request : undefined,
    agentRoles: bridge.agentRoles,
    fleetHealth: bridge.fleetHealth,
    publishApproval: bridge.publishApproval,
    nodeId,
    status: socketStatus,
    leaseStore,
    sendStore,
    keyboardStore,
    spawnStore,
    killStore,
    forgetStore,
    renameStore,
    parentStore,
    restartStore,
    corpusStore,
    inboxStore,
    paneRecentStore,
    pastConversationsStore,
    chatTranscript,
    claimLease: bridge.claimLease,
    renewLease: bridge.renewLease,
    releaseLease: bridge.releaseLease,
    sendInput: bridge.sendInput,
    sendKeys: bridge.sendKeys,
    sendTerminalReply: bridge.sendTerminalReply,
    takeoverAvailable: bridge.takeoverAvailable,
    effortKeysAvailable: bridge.effortKeysAvailable,
    compact: bridge.compact,
    sessionCommandsAvailable: bridge.sessionCommandsAvailable,
    sendSessionCommand: bridge.sendSessionCommand,
    clearInputLine: bridge.clearInputLine,
    cancelWaiting: bridge.cancelWaiting,
    sendPrompt: bridge.sendPrompt,
    attachmentsNegotiated: bridge.attachmentsNegotiated,
    answerStore,
    directoryStore,
    directoryResolveStore,
    sendAnswer: bridge.sendAnswer,
    spawnAgent: bridge.spawnAgent,
    listDirectory: bridge.listDirectory,
    resolveDirectory: bridge.resolveDirectory,
    listSessions: bridge.listSessions,
    readPaneRecent: bridge.readPaneRecent,
    sendKill: bridge.sendKill,
    killTakeoverAvailable: bridge.killTakeoverAvailable,
    sendForget: bridge.sendForget,
    answerJoin: bridge.answerJoin,
    sendRename: bridge.sendRename,
    sendPaneSize: bridge.sendPaneSize,
    sendParent: bridge.sendParent,
    sendRestart: bridge.sendRestart,
    restartAvailable: bridge.restartAvailable,
    requestCorpusStatus: bridge.requestCorpusStatus,
    requestCorpusListing: bridge.requestCorpusListing,
    requestCorpusPrefixes: bridge.requestCorpusPrefixes,
    readCorpus: bridge.readCorpus,
    cancelCorpus: bridge.cancelCorpus,
    requestInbox: bridge.requestInbox,
    promoteInbox: bridge.promoteInbox,
    discardInbox: bridge.discardInbox,
    close,
  };
}

// The same test the inbox page applies to the fleet snapshot: a live feed offering corpus.inbox.
/** A machine's image mark counts only when this connection's sidecar offered images too. */
function withNegotiatedAttachments(message: ServerMessage, sidecarOffersAttachments: boolean): ServerMessage {
  if (message.type !== "agent.feed.status" || message.promptAttachments === undefined || sidecarOffersAttachments) {
    return message;
  }
  const withoutMark = { ...message };
  delete withoutMark.promptAttachments;
  return withoutMark;
}

function advertisesCorpusInbox(message: AgentFeedStatusMessage): boolean {
  return message.status === "feed-available" && message.actionCapabilities?.includes("corpus.inbox") === true;
}

const OCCURRENCE_TARGET_REFUSAL = "This pane is not connected";

function takeoverInputAvailable(negotiatedVersion: number | undefined): boolean {
  return negotiatedVersion !== undefined;
}

function occurrenceTargetAvailable(negotiatedVersion: number | undefined): boolean {
  return negotiatedVersion !== undefined;
}

function buildSessionTextMessage(options: Readonly<{
  requestId: string;
  key: SendKey;
  epoch: number;
  text: string;
  kind: SendKind;
  terminalKeystroke: boolean;
  attachments?: readonly EncodedPromptAttachment[] | undefined;
  delivery?: PromptDeliveryWay | undefined;
  takeover: boolean;
}>) {
  const { requestId, key, epoch, text, kind, terminalKeystroke, attachments, delivery, takeover } = options;
  const target = targetOccurrenceField(key.targetOccurrenceId);
  const takeoverField = takeover ? { takeover: true } : {};
  if (kind === "input") {
    return {
      type: "session.input" as const,
      requestId,
      nodeId: key.nodeId,
      sessionId: key.sessionId,
      ...target,
      epoch,
      data: text,
      ...(terminalKeystroke ? { terminalKeystroke: true } : {}),
      ...takeoverField,
    };
  }
  return {
    type: "session.prompt" as const,
    requestId,
    nodeId: key.nodeId,
    sessionId: key.sessionId,
    ...target,
    epoch,
    prompt: text,
    ...(attachments === undefined ? {} : { attachments }),
    ...(delivery === undefined ? {} : { delivery }),
    ...takeoverField,
  };
}

function targetOccurrenceField(targetOccurrenceId: string | undefined): { readonly occurrenceId?: string } {
  return targetOccurrenceId === undefined ? {} : { occurrenceId: targetOccurrenceId };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
