import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { useCallback, useEffect, useMemo, useRef, type ComponentProps } from "react";
import { machineNamesFromFeeds, needsYouForDisplay } from "../../shared/fleet/derive.ts";
import { connectionForDisplay, displayForSnapshot, heldWhileWaiting, leaseForDisplay, mayActWithKeys, paneActPhase, senderForPhase, type ActPhase, type HeldConnection } from "../../shared/fleet/display.ts";
import { useTerminalView } from "../../shared/fleet/terminals.ts";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearch } from "@tanstack/react-router";

import { loginRedirectTarget, useOptionalAuth } from "../auth.ts";
import { CenterNotFound } from "../components/CenterNotFound.tsx";
import { UnauthenticatedState } from "../components/RouteStates.tsx";
import { OperatorAskIndicator } from "../components/OperatorAskIndicator.tsx";
import { Shell, type ShellProps } from "../layout/Shell.tsx";
import { useRememberAgentsView } from "../layout/agentsView.tsx";
import { sessionAgentsViewTarget, startingAgentsViewTarget } from "../layout/agentsViewTarget.ts";
import {
  createUnclaimedLeaseState,
  leaseStateMap,
  occurrenceLeaseKey,
  useLeaseKeepalive,
  useLeaseStates,
  useResumeSettling,
  useLeaseTransport,
  type LeaseTransportContextValue,
  type LeaseKey,
  type LeaseState,
} from "../../features/lease/index.ts";
import {
  useSendRecords,
  useSendTransport,
  type SendTransportContextValue,
} from "../../features/send/index.ts";
import {
  useAnswerRecord,
  useAnswerTransport,
  type AnswerRecord,
  type AnswerTransportContextValue,
} from "../../features/answer/index.ts";
import {
  AgentDeparted,
  AgentStuck,
  AgentSurface,
  OwnCardContext,
  type AgentQuestion,
  type AgentSurfaceProps,
  useStopControl,
  usesGuardedStop,
  withResumeSettling,
  type StartingKillState,
  type StopControl,
} from "../../features/agent/index.ts";
import {
  DISPLAY_FAILURE,
  formatMachineFailure,
  machineCanStreamPanes,
  terminalKeySequence,
  useTerminalPane,
} from "../../features/terminal/index.ts";
import type { RenderedForgetState } from "../../features/forget/index.ts";
import { NOT_CONNECTED_NOTICE, STOP_UNCONFIRMED_NOTICE } from "../../features/keyboard/index.ts";
import { resolveSidecarWebSocketUrl } from "../../features/transport/index.ts";
import {
  chatAvailability,
  chatInputState,
  chatSentPrompts,
  fullOutputAvailability,
} from "../../features/chat/index.ts";
import { AgentChat, ChatUnavailable } from "../../features/chat/index.tsx";
import {
  FleetCount,
  FleetRail,
  TerminalGroup,
  newGroupMenuItem,
  useNewGroupClosesWithPage,
  preSessionNavigator,
  RailResizeHandle,
  agentWord,
  headsCard,
  StatusWordBadge,
  isStartingAgentStuck,
  overviewCardAnchor,
  selectAgent,
  sessionLeaseKeys,
  selectDeparture,
  useFleetSnapshot,
  useFleetUiStore,
  useRailGroups,
  type RailGroupsControls,
  useRailWidthControls,
} from "../../features/fleet/index.ts";
import { pinnedMachineNames } from "../../features/settings/index.ts";
import type {
  AgentRow,
  DepartedAgent,
  FleetSnapshot,
  FeedState,
  MachineFeed,
  NeedsYouItem,
  SessionAgentRow,
} from "../../shared/fleet/model.js";
import { resolveAgentRoute, type AgentRouteTarget } from "../../shared/fleet/replacement.js";
import {
  agentRouteSearch,
  rowMatchesSelection,
  selectionForRow,
  selectionFromRoute,
  type OpenFileSearch,
  type AgentSelection,
} from "../../shared/fleet/selection.js";
import { MachineFeedsStrip, NeedsYouStrip } from "../../shared/index.ts";
import { pinnedOccurrenceView } from "../../features/spawn/index.ts";
import { formatHostUpdateNotice, visibleTransportNotice } from "../../shared/fleet/transport.js";
import { isRunningWithoutSession } from "../../features/fleet/startingAge.js";
import { RestartNotices } from "../../features/restart/components/RestartNotices.tsx";
import { useStuckAgentActions } from "./useStuckAgentActions.ts";
import { useLinearTeamKeys } from "../linear-team-keys.ts";
import { modelMenuName, modelSwitchCommand, modelSwitchTarget, supportedAgentKindFor } from "@cairn/contract";
import { knownModelsForKind } from "../../features/spawn/launchOptions.ts";
import { commandSender, compactControl, modelSwitchSender, modelSwitchWay, type CommandActions, type CompactControl, type SendCommand } from "../../features/agent/commandRun.ts";
import { useKillConfirmation, type KillConfirmationControl } from "./useKillConfirmation.ts";
import { killSurfaceForConfirmation } from "./killSurface.ts";
import { KillProcessReport } from "./KillProcessReport.tsx";
import { stuckRailActions } from "./StuckRailActions.tsx";
import { agentNameHeading, railRowShell } from "./RailRowShell.tsx";
import { LiveAgents } from "../LiveAgents.tsx";
import {
  killTargetForAgent,
  sendAnswerForAgent,
  sendInputForAgent,
  sendKeysForAgent,
  sendKeysForStartingAgent,
  namedSend,
  promptSubmitForAgent,
  cancelWaitingForAgent,
  clearLineForAgent,
  sendPromptForStartingAgent,
} from "./agentSend.ts";
import type { TerminalDataSource } from "../../features/send/index.ts";

function nativePaneDimensions(agent: AgentRow | null | undefined): {
  readonly nativeRows?: number;
  readonly nativeColumns?: number;
  readonly paneSize?: AgentRow["paneSize"];
} {
  return {
    ...(agent?.nativeRows === undefined ? {} : { nativeRows: agent.nativeRows }),
    ...(agent?.nativeColumns === undefined ? {} : { nativeColumns: agent.nativeColumns }),
    ...(agent?.paneSize === undefined ? {} : { paneSize: agent.paneSize }),
  };
}

function QueryState({
  message,
  error,
}: {
  message: string;
  error?: boolean;
}): React.JSX.Element {
  return (
    <section
      aria-label={error ? "Fleet error" : "Fleet loading"}
      className="flex min-h-full items-center justify-center p-5"
    >
      <p className={error ? "text-caution" : "text-ink-2"} role={error ? "alert" : "status"}>
        {message}
      </p>
    </section>
  );
}

function isOverviewView(searchString: string): boolean {
  return new URLSearchParams(searchString).get("view") === "overview";
}

/** The per-orchestrator overview became the home page's card for that orchestrator (CAI-2724). */
function overviewRedirect(requested: boolean, agent: AgentRow | null, snapshot: FleetSnapshot): React.JSX.Element | null {
  if (!requested) {
    return null;
  }
  // The transport turns live only after the roster arrives, so before then a missing agent may still come.
  if (agent === null && snapshot.transport.state !== "live") {
    return <Shell center={<QueryState message="Loading fleet state." />} />;
  }
  // An agent no longer in the fleet has no card, so the address still leaves the old view for home.
  const card = agent === null ? null : overviewCardAnchor(snapshot.agents, agent);
  return card === null ? <Navigate replace to="/" /> : <Navigate hash={card} replace to="/" />;
}

function headedOverviewCard(agent: AgentRow | null, rows: readonly AgentRow[]): string | null {
  return agent === null ? null : overviewCardAnchor(rows, agent, { asHead: true });
}

function rowSelectionOf(agent: SessionAgentRow | null): AgentSelection | null {
  return agent === null ? null : selectionForRow(agent);
}

function questionFor(agent: AgentRow): AgentQuestion | null {
  if (agent.assignment !== "question" || agent.questionId === null) {
    return null;
  }

  return {
    id: agent.questionId,
    ...(agent.questionAcceptsText === true ? { acceptsText: true } : {}),
    ...(agent.questionNeedsOpen === true ? { needsOpen: true } : {}),
  };
}

interface AgentSurfacePropsInput {
  agent: SessionAgentRow;
  machineFeed: MachineFeed;
  leaseState: LeaseState;
  leaseTransport: LeaseTransportContextValue;
  sendTransport: SendTransportContextValue;
  answerTransport: AnswerTransportContextValue;
  answerRecord: AnswerRecord | undefined;
  killControl: KillConfirmationControl;
  terminalPane: ReturnType<typeof useTerminalPane>;
  stopControl: StopControl;
  sends: AgentSurfaceProps["sends"];
  phase: ActPhase;
}

// Mounted as a component so only an open chat reads the team keys.
function LinkedAgentChat(props: Omit<ComponentProps<typeof AgentChat>, "teamKeys">): React.JSX.Element {
  return <AgentChat {...props} teamKeys={useLinearTeamKeys()} />;
}

/** The Chat side of the terminal's switcher: the live chat, or the machine's reason it cannot open. */
function chatForAgent(
  agent: AgentRow,
  machineFeed: MachineFeed | undefined,
  sends: AgentSurfaceProps["sends"],
  sessionChanging = false,
  /** Absent where no prompt can carry an image. */
  sendTransport?: SendTransportContextValue,
): NonNullable<AgentSurfaceProps["terminal"]["chat"]> {
  const availability = chatAvailability(agent, machineFeed);
  if (availability.kind === "unavailable") {
    return {
      tabLabel: "Chat · unavailable",
      available: false,
      render: ({ showTerminal }) => <ChatUnavailable bare onShowTerminal={showTerminal} reason={availability.reason} />,
    };
  }
  return {
    tabLabel: "Chat",
    render: ({ active, showTerminal, showToolCalls, toolCalls }) => (
      <LinkedAgentChat
        active={active}
        bare
        agentName={agent.name}
        paneId={agent.paneId}
        fullOutput={fullOutputAvailability(agent.machine, machineFeed)}
        githubRepo={agent.githubRepo}
        agentKind={agent.agentKind}
        inputState={chatInputState(agent)}
        inputUnknownReason={agent.inputUnknownReason}
        key={`${agent.machine}\u0000${agent.paneId}`}
        nodeId={agent.machine}
        onShowTerminal={showTerminal}
        onShowToolCalls={showToolCalls}
        sentPrompts={chatSentPrompts(sends ?? [], (sendId) => sendTransport?.store.attachmentsFor(sendId))}
        sessionChanging={sessionChanging}
        sessionId={availability.sessionId}
        toolCalls={toolCalls}
        vendor={availability.vendor}
      />
    ),
  };
}

function terminalProtocolError(
  feedState: FeedState,
  protocolError: ReturnType<typeof useTerminalPane>["protocolError"],
): ReturnType<typeof useTerminalPane>["protocolError"] {
  return feedState === "live" || protocolError === DISPLAY_FAILURE
    ? protocolError
    : { line: formatMachineFailure("transport-failed").line, details: `Agent feed is ${feedState}.` };
}

/** A session command refused in the page's own words while the host is not answering. */
const refusingCommand: SendCommand = () => Promise.resolve({ outcome: "refused", reason: NOT_CONNECTED_NOTICE });
type HeldTerminalLine = { frameState: ReturnType<typeof useTerminalPane>["frameState"]; protocolError: ReturnType<typeof useTerminalPane>["protocolError"]; notConnected: ReturnType<typeof useTerminalPane>["notConnected"] };
const heldTerminalLines = new Map<string, HeldTerminalLine>();
function commandActions(
  agent: SessionAgentRow,
  leaseState: LeaseState,
  sendTransport: SendTransportContextValue,
  phase: ActPhase,
  connection: HeldConnection,
): CommandActions | undefined {
  if (agent.agentKind !== "claude") return undefined;
  const send = senderForPhase(phase, () => commandSender(agent, leaseState, sendTransport), refusingCommand);
  if (phase === "live" ? send === undefined : connection.commands[agent.machine] !== true) return undefined;
  return { send: send ?? refusingCommand };
}

function modelSwitch(agent: SessionAgentRow, machineFeed: MachineFeed, leaseState: LeaseState, sendTransport: SendTransportContextValue, phase: ActPhase, connection: HeldConnection): AgentSurfaceProps["modelSwitch"] {
  const kind = supportedAgentKindFor(agent.agentKind ?? "");
  // A paid key is reached only under its own model names, which the agent's menu does not have.
  if (kind === undefined || agent.paidKey !== undefined || agent.paidRecord !== undefined) return undefined;
  if (modelSwitchWay(kind) === "restart") {
    if (agent.geminiRoute === undefined) return { way: "restart", models: [], routeUnavailable: "Route unknown" };
    const models = machineFeed.geminiRouteModels?.[agent.geminiRoute] ?? [];
    return models.length === 0 ? { way: "restart", models: [], routeUnavailable: "Models unavailable" } : { way: "restart", models };
  }
  const models = knownModelsForKind(kind, machineFeed).filter((model) => modelMenuName(kind, model) !== undefined
    && modelSwitchTarget(modelSwitchCommand(model)) !== undefined);
  if (models.length === 0) return undefined;
  const send = senderForPhase(phase, () => modelSwitchSender(agent, leaseState, sendTransport), refusingCommand);
  if (phase === "live" ? send === undefined : connection.commands[agent.machine] !== true) return undefined;
  return { send: send ?? refusingCommand, models };
}
function compactFor(agent: SessionAgentRow, machineFeed: MachineFeed, sendTransport: SendTransportContextValue, phase: ActPhase): CompactControl | undefined {
  if (machineFeed.feed === "live" && machineFeed.reason !== undefined
    && machineFeed.actionCapabilities?.includes("agent.compact.proof") !== true) {
    return { kind: "unavailable", reason: machineFeed.reason };
  }
  if (phase !== "live") {
    return machineFeed.feed === "live" && machineFeed.actionCapabilities?.includes("agent.compact.proof") === true
      ? { kind: "available", request: () => Promise.resolve({ outcome: "refused", reason: NOT_CONNECTED_NOTICE }) }
      : compactControl(agent, machineFeed, undefined);
  }
  return compactControl(agent, machineFeed, sendTransport.compact);
}
function stopSenderFor(agent: SessionAgentRow, machineFeed: MachineFeed, stopControl: StopControl): (() => boolean) | undefined {
  return !usesGuardedStop(agent.agentKind) || machineFeed.guardedStop === true ? stopControl.onStop : undefined;
}
/** Stop's sender by phase: live sends, waiting refuses in the notice line, finished is unreachable behind the disabled look. */
function stopSenderForPhase(agent: SessionAgentRow, machineFeed: MachineFeed, stopControl: StopControl, sendTransport: SendTransportContextValue, phase: ActPhase): (() => boolean) | undefined {
  if (phase === "live") return stopSenderFor(agent, machineFeed, stopControl);
  if (phase === "finished") return () => false;
  return () => {
    sendTransport.keyboardStore.markInputDropped({ nodeId: agent.machine, sessionId: agent.sessionId }, NOT_CONNECTED_NOTICE);
    return false;
  };
}
/** The surface's senders, built from the held row so they stay drawn, and refusing unless the phase is live. */
function surfaceSenders(
  agent: SessionAgentRow,
  machineFeed: MachineFeed,
  leaseState: LeaseState,
  sendTransport: SendTransportContextValue,
  answerTransport: AnswerTransportContextValue,
  stopControl: StopControl,
  phase: ActPhase,
  connection: HeldConnection,
): Pick<AgentSurfaceProps, "onClearLine" | "onCancelWaiting" | "onSendPrompt" | "onStop" | "onSendEffortKey" | "onAnswer"> {
  return {
    onClearLine: senderForPhase(phase, () => clearLineForAgent(agent, machineFeed, leaseState, sendTransport), () => Promise.resolve({ failed: NOT_CONNECTED_NOTICE })),
    onCancelWaiting: senderForPhase(phase, () => cancelWaitingForAgent(agent, leaseState, sendTransport), () => Promise.resolve({ failed: NOT_CONNECTED_NOTICE })),
    onSendPrompt: senderForPhase(phase, () => promptSubmitForAgent(agent, agent.feed, machineFeed.os, leaseState, sendTransport), () => NOT_CONNECTED_NOTICE),
    onStop: stopSenderForPhase(agent, machineFeed, stopControl, sendTransport, phase),
    onSendEffortKey: connection.effortKeys ? senderForPhase<NonNullable<AgentSurfaceProps["onSendEffortKey"]>>(phase, () => (key, onDelivery) => {
      const data = terminalKeySequence(key, { applicationCursor: false, ctrl: false });
      return sendKeysForAgent(agent, agent.feed, leaseState, sendTransport, data, "user", onDelivery);
    }, () => false) : undefined,
    onAnswer: senderForPhase<NonNullable<AgentSurfaceProps["onAnswer"]>>(phase, () => (questionId, answer, freeText, open) =>
      agent.questionId === questionId ? sendAnswerForAgent(agent, leaseState, answerTransport, questionId, answer, freeText, open) : null, () => null),
  };
}

function createAgentSurfaceProps({
  agent,
  machineFeed,
  leaseState,
  leaseTransport,
  sendTransport,
  answerTransport,
  answerRecord,
  killControl,
  terminalPane,
  stopControl,
  sends,
  phase,
}: AgentSurfacePropsInput): AgentSurfaceProps {
  const currentUser = leaseTransport.store.ownerId ?? "";
  const unavailableReason = phase === "finished" ? NOT_CONNECTED_NOTICE : undefined;
  const surfaceLeaseState = leaseForDisplay(phase, `${agent.machine}:${agent.sessionId}`, leaseState);
  const terminalLine = heldWhileWaiting(heldTerminalLines, phase, `${agent.machine}:${agent.sessionId}`, {
    frameState: terminalPane.frameState, protocolError: terminalProtocolError(agent.feed, terminalPane.protocolError), notConnected: terminalPane.notConnected });
  const connection = connectionForDisplay(phase, {
    takeover: sendTransport.takeoverAvailable?.() === true, effortKeys: sendTransport.effortKeysAvailable?.() === true,
    attachments: sendTransport.attachmentsNegotiated?.() === true,
    commands: { [agent.machine]: sendTransport.sessionCommandsAvailable?.(agent.machine) === true } });
  return {
    ...killSurfaceForConfirmation(killControl, agent, leaseState, phase),
    nameHeading: agentNameHeading(agent, machineFeed),
    answerRecord,
    agent,
    machineFeed,
    currentUser,
    leaseOwner: leaseState.ownerId,
    leaseState: surfaceLeaseState,
    terminal: {
      frameState: terminalLine.frameState,
      droppedOutput: terminalPane.droppedOutput,
      resetReason: terminalPane.epochReason,
      scrollbackLabel: terminalPane.scrollbackLabel,
      paneContent: terminalPane.paneContent,
      keyRow: terminalPane.keyRow,
      protocolError: terminalLine.protocolError,
      notConnected: terminalLine.notConnected,
      onRetry: senderForPhase(phase, () => terminalPane.retry, () => undefined),
      keyboardRefusalReason: stopControl.refusalReason,
      chat: chatForAgent(agent, machineFeed, sends, false, sendTransport),
    },
    keyboardOutcome: stopControl.outcome,
    keyboardPendingCount: stopControl.pendingCount,
    question: questionFor(agent),
    sends: sends ?? [],
    sendStore: sendTransport.store,
    controlsUnavailableReason: unavailableReason,
    promptUnavailableReason: unavailableReason,
    controlsHeld: phase === "finished",
    ...surfaceSenders(agent, machineFeed, leaseState, sendTransport, answerTransport, stopControl, phase, connection),
    sendHeld: phase !== "live",
    takeoverAvailable: connection.takeover,
    attachmentsAvailable: machineFeed.promptAttachments === true && connection.attachments,
    onCommand: commandActions(agent, leaseState, sendTransport, phase, connection),
    compact: compactFor(agent, machineFeed, sendTransport, phase),
    modelSwitch: modelSwitch(agent, machineFeed, leaseState, sendTransport, phase, connection),
  };
}

function stopKeyboardTarget(agent: SessionAgentRow | null | undefined) {
  return agent == null ? {} : { keyboardKey: { nodeId: agent.machine, sessionId: agent.sessionId } };
}

/**
 * The surface while the pane's session is being replaced, or while the new session's lease is not
 * read yet: the same component, so the open chat and its switcher state stay mounted, with every
 * input, lease and kill control off and addressed to no session (CAI-2219).
 */
function pausedAgentSurfaceProps(
  agent: SessionAgentRow,
  machineFeed: MachineFeed,
  terminalPane: ReturnType<typeof useTerminalPane>,
  reason: string,
  sessionChanging: boolean,
  stopControl: StopControl,
  machineWaiting = false,
  phase: ActPhase = "live",
): AgentSurfaceProps {
  const terminalLine = heldWhileWaiting(heldTerminalLines, phase, `${agent.machine}:${agent.sessionId ?? agent.occurrenceId ?? agent.id}`, {
    frameState: terminalPane.frameState, protocolError: terminalProtocolError(machineFeed.feed, terminalPane.protocolError), notConnected: terminalPane.notConnected });
  return {
    agent,
    machineFeed,
    machineWaiting,
    currentUser: "",
    leaseOwner: null,
    leaseState: { ...createUnclaimedLeaseState(), resumePending: true },
    terminal: {
      frameState: terminalLine.frameState,
      droppedOutput: terminalPane.droppedOutput,
      resetReason: terminalPane.epochReason,
      scrollbackLabel: terminalPane.scrollbackLabel,
      paneContent: terminalPane.paneContent,
      keyRow: machineWaiting ? null : terminalPane.keyRow,
      protocolError: terminalLine.protocolError,
      notConnected: terminalLine.notConnected,
      ...(machineWaiting ? {} : { onRetry: terminalPane.retry }),
      keyboardRefusalReason: stopControl.refusalReason === STOP_UNCONFIRMED_NOTICE ? stopControl.refusalReason : null,
      chat: chatForAgent(agent, machineFeed, [], sessionChanging),
    },
    question: null,
    sends: [],
    killAvailable: false,
    ...(machineWaiting ? {} : { controlsUnavailableReason: reason, promptUnavailableReason: reason }),
  };
}

/** The pane's last shown row, when the replaced launch the route names left that same pane. */
function retainedPaneRow(
  shown: SessionAgentRow | null,
  departure: DepartedAgent | null,
): SessionAgentRow | null {
  return shown !== null
    && departure !== null
    && shown.machine === departure.machine
    && shown.id === departure.agentId
    && shown.paneId === departure.paneId
    && shown.occurrenceId === departure.occurrenceId
    ? shown
    : null;
}

interface AgentRouteResolution {
  readonly routeTarget: AgentRouteTarget | null;
  readonly paneAgent: SessionAgentRow | null;
  readonly actionSelection: AgentSelection | null;
  readonly terminalAgent: SessionAgentRow | null;
  readonly paused: AgentPageCenterInput["paused"];
  readonly ownCard: boolean;
}

function useAgentRouteTarget(
  snapshot: FleetSnapshot | undefined,
  routeSelection: AgentSelection,
  navigate: ReturnType<typeof useNavigate>,
  view: string | undefined,
  openFile: OpenFileSearch,
): AgentRouteResolution {
  const routeTarget = snapshot === undefined ? null : resolveAgentRoute(snapshot, routeSelection);
  const waitingForMachine = snapshot?.transport.state === "live" && routeTarget?.kind !== "departed"
    ? snapshot.feeds.find((feed) => feed.machine === routeSelection.machine
      && (feed.feed === "unreachable" || feed.rosterComplete === false))
    : undefined;
  const paneAgent = routeTarget?.kind === "agent" && waitingForMachine === undefined ? routeTarget.agent : null;
  const actionSelection = paneAgent === null ? null : selectionForRow(paneAgent);
  const ownCard = paneAgent !== null && snapshot !== undefined && headsCard(paneAgent, snapshot.agents);
  const lastShown = useLastShownRow(paneAgent, ownCard);
  const shownAgent = lastShown?.row ?? null;
  useFollowedRoute(navigate, routeTarget?.kind === "agent" && routeTarget.followed ? actionSelection : null, view, openFile);
  const retained = waitingForMachine !== undefined && shownAgent !== null && rowMatchesSelection(shownAgent, routeSelection)
    ? shownAgent
    : null;
  // Keep the terminal target while input is paused so the last frame is not cleared.
  const terminalAgent = paneAgent ?? retained;
  const machineNotice = waitingForMachine === undefined ? null
    : waitingForMachine.feed === "unreachable"
      ? `${waitingForMachine.machineName ?? waitingForMachine.machine} is not connected`
      : "Waiting for the machine's agent list.";
  const paused: AgentPageCenterInput["paused"] = machineNotice === null
    ? (snapshot === undefined ? null : changingView(routeTarget, shownAgent, snapshot))
    : { shown: retained, machineFeed: waitingForMachine, reason: machineNotice, message: machineNotice, machineWaiting: true };
  return { routeTarget, paneAgent, actionSelection, terminalAgent, paused, ownCard: paused?.shown != null ? lastShown?.ownCard === true : ownCard };
}

/** The action row read from the unfiltered fleet, by the same selection the page resolved. */
function actionRow(snapshot: FleetSnapshot | undefined, selection: AgentSelection | null): SessionAgentRow | null {
  return snapshot === undefined || selection === null ? null : selectAgent(snapshot, selection);
}

/** The row the page last showed as live, kept so a replacement can leave its surface mounted. */
function useLastShownRow(paneAgent: SessionAgentRow | null, ownCard: boolean) {
  const shownAgentRef = useRef<{ row: SessionAgentRow; ownCard: boolean } | null>(null);
  useEffect(() => {
    if (paneAgent !== null) {
      shownAgentRef.current = { row: paneAgent, ownCard };
    }
  });
  return shownAgentRef.current;
}

/** Replaces the URL with the followed successor's identity, keeping the view and any open file. */
function useFollowedRoute(
  navigate: ReturnType<typeof useNavigate>,
  followed: AgentSelection | null,
  view: string | undefined,
  { file, fileFragment }: OpenFileSearch,
): void {
  const sessionId = followed?.sessionId ?? null;
  const machine = followed?.machine;
  const occurrenceId = followed?.occurrenceId;
  const agentId = followed?.agentId;
  useEffect(() => {
    if (sessionId === null) {
      return;
    }
    void navigate({
      to: "/agents/$sessionId",
      params: { sessionId },
      search: agentRouteSearch({
        sessionId,
        ...(machine === undefined ? {} : { machine }),
        ...(occurrenceId === undefined ? {} : { occurrenceId }),
        ...(agentId === undefined ? {} : { agentId }),
      }, view, {
        ...(file === undefined ? {} : { file }),
        ...(fileFragment === undefined ? {} : { fileFragment }),
      }),
      replace: true,
    });
  }, [agentId, file, fileFragment, machine, navigate, occurrenceId, sessionId, view]);
}

function changingView(
  routeTarget: AgentRouteTarget | null,
  shownAgent: SessionAgentRow | null,
  snapshot: FleetSnapshot,
): AgentPageCenterInput["paused"] {
  if (routeTarget?.kind !== "changing") {
    return null;
  }
  const shown = retainedPaneRow(shownAgent, routeTarget.departure);
  return {
    shown,
    reason: "Session changing.",
    message: "Session changing. Waiting for the new session in this pane.",
    machineFeed: shown === null ? undefined : snapshot.feeds.find((machineFeed) => machineFeed.machine === shown.machine),
  };
}

export function agentNavigator(
  navigate: ReturnType<typeof useNavigate>,
): (target: string | AgentSelection) => void {
  return (target) => {
    const selection = typeof target === "string" ? { sessionId: target } : target;
    void navigate({
      to: "/agents/$sessionId",
      params: { sessionId: selection.sessionId },
      search: agentRouteSearch(selection, "terminal"),
    });
  };
}

/** The feed a legacy claim may use: the agent's own only while acting is allowed. */
function startingMachineReady(actable: boolean, feed: MachineFeed | undefined): boolean {
  return actable && machineCanStreamPanes(feed);
}
function agentFeedIfActable(agent: AgentRow | null | undefined, actable: boolean): FeedState | undefined {
  return actable ? agent?.feed : undefined;
}
function feedOfAgentMachine(snapshot: FleetSnapshot | undefined, agent: AgentRow | null | undefined): MachineFeed | undefined {
  return agent == null ? undefined : snapshot?.feeds.find((candidate) => candidate.machine === agent.machine);
}
interface FleetShellChromeInput {
  readonly snapshot: FleetSnapshot;
  readonly attentionItems: readonly NeedsYouItem[];
  readonly selection: AgentSelection | null;
  readonly expandedGroupIds: readonly string[];
  readonly railWidthControls: ReturnType<typeof useRailWidthControls>;
  readonly onAgentSelect: (target: string | AgentSelection) => void;
  readonly onPreSessionSelect: (row: AgentRow) => void;
  readonly onGroupToggle: (groupId: string) => void;
  readonly railGroups: RailGroupsControls;
  readonly headerNote?: React.ReactNode;
  /** Menu items after New group, for what only this agent offers. */
  readonly agentMenuItems?: NonNullable<ShellProps["menuItems"]>;
}

/**
 * Every Shell slot an agent screen fills apart from the centre pane.
 *
 * Both agent routes build the frame from this, so a screen whose agent has no session
 * still shows the fleet rail, the attention strip and the machine feeds.
 */
export function fleetShellChrome({
  snapshot,
  attentionItems,
  selection,
  expandedGroupIds,
  railWidthControls,
  onAgentSelect,
  onPreSessionSelect,
  onGroupToggle,
  railGroups,
  headerNote,
  agentMenuItems = [],
}: FleetShellChromeInput): Omit<ShellProps, "center"> {
  const transportNotice = formatHostUpdateNotice(snapshot.transport) === null
    ? visibleTransportNotice(snapshot.transport)
    : null;
  return {
    railHandle: <RailResizeHandle {...railWidthControls} />,
    railWidth: railWidthControls.width,
    menuItems: [newGroupMenuItem(railGroups.snapshot, "rail"), ...agentMenuItems],
    floatingNotice: transportNotice === null ? null : (
      <span className="cairn-transport-notice text-step--1 text-caution" role="status">{transportNotice}</span>
    ),
    headerContent: (
      <>
        <FleetCount rows={snapshot.agents} machineFeeds={snapshot.feeds} />
        {headerNote}
      </>
    ),
    topStrip: (
      <NeedsYouStrip
        feeds={snapshot.feeds}
        items={attentionItems}
        onSelect={onAgentSelect}
        selectedSessionId={selection?.sessionId ?? null}
      />
    ),
    rail: (
      <FleetRail
        expandedGroupIds={expandedGroupIds}
        machineFeeds={snapshot.feeds}
        railWidth={railWidthControls.width}
        onAgentSelect={onAgentSelect}
        onPreSessionSelect={onPreSessionSelect}
        onGroupToggle={onGroupToggle}
        rows={snapshot.agents}
        selection={selection}
        renderStuckActions={stuckRailActions(snapshot.feeds)}
        renderRowShell={railRowShell(snapshot.feeds, snapshot.agents)}
        terminals={<TerminalGroup feeds={snapshot.feeds} />}
        railNotices={<><OperatorAskIndicator connecting={snapshot.transport.state === "connecting"} pinned /><RestartNotices rows={snapshot.agents} /></>}
        railGroups={railGroups}
        pinnedMachines={pinnedMachineNames(snapshot.feeds)}
        overviewRow={<Link className="fleet-rail__overview-row" to="/">Overview</Link>}
      />
    ),
    bottomStrip: <MachineFeedsStrip collapsible feeds={snapshot.feeds} />,
  };
}

/** The phone top bar's way back to the fleet, with the count of other agents that need the operator. */
interface PhoneBack {
  readonly onBack: () => void;
  readonly backCount: number;
}

/** A centre the phone shows full-screen, because it carries its own back control. */
interface AgentCenter {
  readonly element: React.JSX.Element;
  readonly fullScreen: boolean;
}

function phoneBackFor(
  navigate: ReturnType<typeof useNavigate>,
  attentionItems: readonly NeedsYouItem[],
  sessionId: string | null,
): PhoneBack {
  return {
    onBack: () => void navigate({ to: "/" }),
    backCount: attentionItems.filter((item) => item.sessionId !== sessionId).length,
  };
}

interface AgentPageCenterInput {
  hostTransportState: FleetSnapshot["transport"]["state"];
  machineNames: ReadonlyMap<string, string>;
  sessionId: string;
  selectedAgent: ReturnType<typeof selectAgent>;
  selectedDeparture: ReturnType<typeof selectDeparture>;
  paused: {
    readonly shown: SessionAgentRow | null;
    readonly machineFeed: MachineFeed | undefined;
    readonly reason: string;
    readonly message: string;
    readonly machineWaiting?: true;
  } | null;
  selectedMachineFeed: MachineFeed | undefined;
  selectedLeaseState: LeaseState | undefined;
  leaseTransport: LeaseTransportContextValue;
  sendTransport: SendTransportContextValue;
  answerTransport: AnswerTransportContextValue;
  answerRecord: AnswerRecord | undefined;
  killControl: KillConfirmationControl;
  terminalPane: ReturnType<typeof useTerminalPane>;
  stopControl: StopControl;
  sends: AgentSurfaceProps["sends"];
  phase: ActPhase;
  onBackToBoard: () => void;
  phoneBack: PhoneBack;
}

interface PreSessionAgentCenterInput {
  machineNames: ReadonlyMap<string, string>;
  agent: AgentRow;
  kill: StartingKillState;
  onKill: () => void;
  normalKill: KillConfirmationControl;
  forget: RenderedForgetState;
  onForget: () => void;
  machineFeed: MachineFeed;
  leaseState: LeaseState;
  leaseTransport: LeaseTransportContextValue;
  sendTransport: SendTransportContextValue;
  terminalPane: ReturnType<typeof useTerminalPane>;
  stopControl: StopControl;
  canAct: boolean;
  phase: ActPhase;
  occurrenceSendRecords: NonNullable<AgentSurfaceProps["sends"]>;
  phoneBack: PhoneBack;
}

function renderPreSessionAgentCenter({
  agent,
  machineNames,
  kill,
  onKill,
  normalKill,
  forget,
  onForget,
  machineFeed,
  leaseState,
  leaseTransport,
  sendTransport,
  terminalPane,
  stopControl,
  canAct,
  phase,
  occurrenceSendRecords,
  phoneBack,
}: PreSessionAgentCenterInput): AgentCenter {
  const stuck = isStartingAgentStuck(agent);
  const heldLeaseState = leaseForDisplay(phase, `${agent.machine}:${agent.sessionId ?? agent.occurrenceId ?? agent.id}`, leaseState);
  const terminalLine = heldWhileWaiting(heldTerminalLines, phase, `${agent.machine}:${agent.sessionId ?? agent.occurrenceId ?? agent.id}`, {
    frameState: terminalPane.frameState, protocolError: terminalProtocolError(agent.feed, terminalPane.protocolError), notConnected: terminalPane.notConnected });
  const agentSurface = (
    <AgentSurface
      {...phoneBack}
      agent={agent}
      nameHeading={agentNameHeading(agent, machineFeed)}
      machineFeed={machineFeed}
      machineNames={machineNames}
      currentUser={leaseTransport.store.ownerId ?? ""}
      leaseOwner={leaseState.ownerId}
      leaseState={heldLeaseState}
      terminal={{
        frameState: terminalLine.frameState,
        droppedOutput: terminalPane.droppedOutput,
        resetReason: terminalPane.epochReason,
        scrollbackLabel: terminalPane.scrollbackLabel,
        paneContent: terminalPane.paneContent,
        keyRow: terminalPane.keyRow,
        protocolError: terminalLine.protocolError,
        notConnected: terminalLine.notConnected,
        onRetry: senderForPhase(phase, () => terminalPane.retry, () => undefined),
        keyboardRefusalReason: stopControl.refusalReason,
        chat: chatForAgent(agent, machineFeed, occurrenceSendRecords),
      }}
      keyboardOutcome={stopControl.outcome}
      keyboardPendingCount={stopControl.pendingCount}
      controlsUnavailableReason={phase === "waiting" || canAct ? undefined : "machine has not acknowledged keyboard authority"}
      controlsHeld={phase === "finished"}
      promptUnavailableReason={agent.inputReady === true && (canAct || phase === "waiting")
        ? undefined
        : "agent is starting"}
      {...killSurfaceForConfirmation(normalKill, agent, leaseState, phase)}
      // The age warning carries Kill for a stuck agent.
      {...(stuck ? { killAvailable: false } : {})}
      sends={occurrenceSendRecords}
      sendStore={sendTransport.store}
      onSendPrompt={(prompt, attachments) => (
        namedSend(sendTransport.store, occurrenceLeaseKey(agent.machine, agent.occurrenceId ?? "", agent.id), () =>
          sendPromptForStartingAgent(agent, agent.feed, leaseState, sendTransport, prompt, attachments))
      )}
      promptSuccessNotice="Sent"
      takeoverAvailable={sendTransport.takeoverAvailable?.() === true}
    />
  );
  let warning: React.JSX.Element | null = null;
  if (stuck) {
    warning = (
      <AgentStuck
        agent={agent}
        startingSeconds={agent.startingSeconds}
        kill={kill}
        onKill={onKill}
        forget={forget}
        onForget={onForget}
        processPanel={<KillProcessReport occurrenceId={agent.occurrenceId ?? null} />}
      />
    );
  } else if (isRunningWithoutSession(agent)) {
    warning = (
      <p className="m-0 border border-border bg-bg-sunk px-3 py-2 text-step--1 text-caution" role="status">
        herdr reports no session for this agent, so {PRODUCT_NAME} can't open it, stop it or show its chat.
      </p>
    );
  }
  // One wrapper in every state: the surface keeps its terminal and draft when the warning appears.
  return { fullScreen: true, element: (
    <div className={warning === null ? "contents" : "grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] gap-3"}>
      {warning}
      {agentSurface}
    </div>
  ) };
}


/** One place for the connection-wide replay wait to meet this screen's single lease. */
function settlingAwareLeaseState(
  leaseState: LeaseState | undefined,
  resumeSettling: boolean,
): LeaseState | undefined {
  return leaseState === undefined ? undefined : withResumeSettling(leaseState, resumeSettling);
}

/** Pane typing and paste for the shown agent; both refuse while the host is not answering for its machine. */
function usePaneKeySenders(
  paneAgent: SessionAgentRow | null,
  paneLeaseState: LeaseState | undefined,
  sendTransport: SendTransportContextValue,
  mayAct: boolean,
): { handleSendKeys: (input: string, source?: TerminalDataSource) => boolean; handlePaste: (pasteData: string) => boolean } {
  const handleSendKeys = useCallback((input: string, source: TerminalDataSource = "user"): boolean => {
    if (!mayAct || paneAgent === null || paneLeaseState === undefined) {
      return false;
    }
    return sendKeysForAgent(paneAgent, paneAgent.feed, paneLeaseState, sendTransport, input, source);
  }, [mayAct, paneAgent, paneLeaseState, sendTransport]);
  const handlePaste = useCallback((pasteData: string): boolean => {
    if (!mayAct || paneAgent === null || paneLeaseState === undefined) {
      return false;
    }
    return sendInputForAgent(paneAgent, paneAgent.feed, paneLeaseState, sendTransport, pasteData);
  }, [mayAct, paneAgent, paneLeaseState, sendTransport]);
  return { handleSendKeys, handlePaste };
}
function useLegacyInputClaim(
  key: LeaseKey | null,
  legacyProtocol: boolean,
  feed: FeedState | undefined,
  overview = false,
): void {
  const { store, claimLease } = useLeaseTransport();
  const resumeSettling = useResumeSettling();
  const { nodeId, sessionId, occurrenceId } = key ?? {};
  useEffect(() => {
    if (!legacyProtocol || resumeSettling || feed !== "live" || overview
      || nodeId === undefined || sessionId === undefined || occurrenceId === "") return;
    const claimKey = { nodeId, sessionId, ...(occurrenceId === undefined ? {} : { occurrenceId }) };
    const claimOnVisible = (): void => {
      if (document.visibilityState !== "visible" || store.isResumeSettling()) return;
      document.removeEventListener("visibilitychange", claimOnVisible);
      const state = store.get(claimKey);
      // Without takeover, the browser needs a claim before it can accept input.
      if (state.kind === "unclaimed" || (state.kind === "lease-unknown" && state.reason === "connection-lost")) {
        claimLease(claimKey);
      }
    };
    document.addEventListener("visibilitychange", claimOnVisible);
    claimOnVisible();
    return () => document.removeEventListener("visibilitychange", claimOnVisible);
  }, [claimLease, feed, legacyProtocol, nodeId, occurrenceId, overview, resumeSettling, sessionId, store]);
}

function agentSurfaceCenter(surface: React.JSX.Element, notice?: string): AgentCenter {
  return { fullScreen: true, element: (
    <div className={notice === undefined ? "contents" : "grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] gap-3"}>
      {notice === undefined ? null : (
        <p className="m-0 border border-border bg-bg-sunk px-3 py-2 text-step--1 text-caution" role="status">{notice}</p>
      )}
      {surface}
    </div>
  ) };
}

function renderAgentCenter({
  hostTransportState,
  machineNames,
  sessionId,
  selectedAgent,
  selectedDeparture,
  paused,
  selectedMachineFeed,
  selectedLeaseState,
  leaseTransport,
  sendTransport,
  answerTransport,
  answerRecord,
  killControl,
  terminalPane,
  stopControl,
  sends,
  phase,
  onBackToBoard,
  phoneBack,
}: AgentPageCenterInput): AgentCenter {
  if (selectedAgent === null && selectedDeparture !== null) {
    return { fullScreen: false, element: (
      <AgentDeparted
        departure={selectedDeparture}
        machineNames={machineNames}
        processPanel={<KillProcessReport occurrenceId={selectedDeparture.occurrenceId} variant="departure" />}
        onBackToBoard={onBackToBoard}
      />
    ) };
  }
  if (paused !== null) {
    return paused.shown === null || paused.machineFeed === undefined
      ? { fullScreen: false, element: <QueryState message={paused.message} /> }
      : agentSurfaceCenter(
          <AgentSurface
            hostTransportState={hostTransportState}
            machineNames={machineNames}
            {...pausedAgentSurfaceProps(paused.shown, paused.machineFeed, terminalPane, paused.reason, true, stopControl, paused.machineWaiting, phase)}
            {...phoneBack}
          />,
          paused.machineWaiting === true ? paused.message : undefined,
        );
  }
  if (selectedAgent === null) {
    return { fullScreen: false, element: <CenterNotFound sessionId={sessionId} /> };
  }
  if (selectedMachineFeed === undefined) {
    return { fullScreen: false, element: <QueryState error message="The selected agent has no machine feed." /> };
  }
  if (selectedLeaseState === undefined) {
    return agentSurfaceCenter(
      <AgentSurface
        hostTransportState={hostTransportState}
        machineNames={machineNames}
        {...pausedAgentSurfaceProps(selectedAgent, selectedMachineFeed, terminalPane, "The session lease is not read yet.", false, stopControl, false, phase)}
        {...phoneBack}
      />
    );
  }
  return agentSurfaceCenter(
    <AgentSurface
      hostTransportState={hostTransportState}
      {...phoneBack}
      machineNames={machineNames}
      {...createAgentSurfaceProps({
        agent: selectedAgent,
        machineFeed: selectedMachineFeed,
        leaseState: selectedLeaseState,
        leaseTransport,
        sendTransport,
        answerTransport,
        answerRecord,
        killControl,
        terminalPane,
        stopControl,
        sends,
        phase,
      })}
    />
  );
}

function preSessionPageTarget(
  view: ReturnType<typeof pinnedOccurrenceView>,
  occurrenceId: string,
  cairnAgentId: string | undefined,
  transferredSessionId: string | undefined,
) {
  const rosterSessionId = view.kind === "session" ? view.sessionId : null;
  // A transfer lacks the successor occurrence; recorded identities must wait for its bound roster row.
  const sessionId = rosterSessionId ?? (cairnAgentId === undefined ? transferredSessionId ?? null : null);
  const waitingForBoundSession = cairnAgentId !== undefined
    && transferredSessionId !== undefined && rosterSessionId === null;
  return {
    sessionId,
    waitingForBoundSession,
    occurrenceId: view.kind === "session" ? view.occurrenceId ?? occurrenceId : occurrenceId,
    agent: view.kind === "starting" && !waitingForBoundSession ? view.agent : undefined,
  };
}

export function PreSessionAgentPage(): React.JSX.Element {
  // Asked for now, so a Kill confirmation already knows the terminal it would close.
  useTerminalView();
  const navigate = useNavigate();
  const { nodeId, agentId } = useParams({
    from: "/_authenticated/agents/on/$nodeId/$agentId",
  });
  const { occurrence, cairnAgent, view } = useSearch({
    from: "/_authenticated/agents/on/$nodeId/$agentId",
  });
  const fleetQuery = useFleetSnapshot();
  const auth = useOptionalAuth();
  const leaseTransport = useLeaseTransport();
  const sendTransport = useSendTransport();
  const expandedGroupIds = useFleetUiStore((state) => state.expandedGroupIds);
  const toggleGroup = useFleetUiStore((state) => state.toggleGroup);
  const railGroups = useRailGroups();
  useNewGroupClosesWithPage();
  const railWidthControls = useRailWidthControls();
  const pinnedOccurrence = occurrence ?? "";
  const leaseKey = occurrenceLeaseKey(nodeId, pinnedOccurrence, agentId);
  const occurrenceSendRecords = useSendRecords(
    pinnedOccurrence.length === 0 ? null : leaseKey,
  );
  const leaseQueries = useLeaseStates([leaseKey]);
  const leaseState = settlingAwareLeaseState(leaseQueries[0]?.data, useResumeSettling());
  const snapshot = fleetQuery.data === undefined
    ? undefined
    : displayForSnapshot(fleetQuery.data).picture;
  const pinnedView = pinnedOccurrenceView(snapshot, nodeId, agentId, pinnedOccurrence, cairnAgent);
  useRememberAgentsView(startingAgentsViewTarget(pinnedView, cairnAgent));
  const { sessionId: pinnedSessionId, occurrenceId: sessionOccurrence, agent, waitingForBoundSession } = preSessionPageTarget(
    pinnedView, pinnedOccurrence, cairnAgent, leaseState?.supersededBySessionId,
  );
  const departure = pinnedView.kind === "departed" ? pinnedView.departure : undefined;
  const machineFeed = snapshot?.feeds.find((candidate) => candidate.machine === nodeId);
  const canAct = mayActWithKeys(fleetQuery.data, nodeId, machineFeed);
  const phase = paneActPhase(fleetQuery.data, agent, null);
  const activeLeaseKey = agent === undefined || machineFeed === undefined || leaseState === undefined
    ? null
    : leaseKey;
  useLeaseKeepalive(activeLeaseKey);
  useLegacyInputClaim(activeLeaseKey, sendTransport.takeoverAvailable?.() === false, agentFeedIfActable(agent, canAct));
  const stopControl = useStopControl({
    agent: null,
    leaseState: undefined,
    keyboardKey: leaseKey,
    keyboardEnabled: pinnedOccurrence.length > 0,
  }, sendTransport);
  const handleSendKeys = useCallback((data: string, source: TerminalDataSource = "user"): boolean => {
    if (!canAct || leaseState === undefined) {
      return false;
    }
    return sendKeysForStartingAgent(leaseKey, leaseState, sendTransport, data, source);
  }, [canAct, leaseKey, leaseState, sendTransport]);
  const {
    kill: startingKill,
    onKill: killStartingAgent,
    forget: startingForget,
    onForget: forgetStartingAgent,
    normalKill,
  } = useStuckAgentActions(agent, nodeId, machineFeed, phase);
  const terminalPane = useTerminalPane({
    nodeId,
    sessionId: leaseKey.sessionId,
    occurrenceId: pinnedOccurrence,
    paneId: agent?.paneId ?? "",
    ...nativePaneDimensions(agent),
    url: resolveSidecarWebSocketUrl(),
    ...(auth?.token === undefined ? {} : { token: auth.token }),
    ...(auth?.accessSession === true ? { credentialless: true } : {}),
    enabled: pinnedOccurrence.length > 0
      && agent !== undefined
      && agent.sessionId === null
      && phase !== "finished"
      && snapshot?.transport.state !== "unauthenticated",
    machineReady: startingMachineReady(canAct, machineFeed),
    onSendKeys: handleSendKeys,
    ...(leaseState === undefined ? {} : { leaseState }),
    harness: agent?.harness,
    noticesApart: true,
  });

  useEffect(() => {
    if (pinnedSessionId === null) {
      return;
    }
    // A session keeps the launch that reached it, so the page it hands over to names that launch.
    void navigate({
      to: "/agents/$sessionId",
      params: { sessionId: pinnedSessionId },
      search: agentRouteSearch({ sessionId: pinnedSessionId, machine: nodeId, occurrenceId: sessionOccurrence }, view),
      replace: true,
    });
  }, [navigate, nodeId, sessionOccurrence, pinnedSessionId, view]);

  if (fleetQuery.isPending) {
    return <Shell center={<QueryState message="Loading the spawned occurrence." />} />;
  }
  if (fleetQuery.isError) {
    return <Shell center={<QueryState error message="Fleet state is unavailable." />} />;
  }

  const liveSnapshot = displayForSnapshot(fleetQuery.data).picture;
  if (liveSnapshot.transport.state === "unauthenticated") {
    return <Shell center={<QueryState error message="The sidecar session is unauthenticated." />} />;
  }

  const navigateToAgent = agentNavigator(navigate);
  const ownCard = agent !== undefined && headsCard(agent, liveSnapshot.agents);
  const chrome = fleetShellChrome({
    snapshot: liveSnapshot,
    attentionItems: needsYouForDisplay(fleetQuery.data),
    selection: null,
    expandedGroupIds,
    railWidthControls,
    onAgentSelect: navigateToAgent,
    onPreSessionSelect: preSessionNavigator((target) => void navigate(target)),
    onGroupToggle: (groupId) => toggleGroup(groupId),
    railGroups,
    headerNote: agent === undefined ? undefined : (
      <StatusWordBadge status={agentWord(agent, ownCard)} className="text-step--1" />
    ),
  });

  if (pinnedOccurrence.length === 0) {
    return (
      <Shell
        {...chrome}
        center={<QueryState error message="The occurrence route is missing its launch identity." />}
      />
    );
  }
  if (pinnedSessionId !== null) {
    return <Shell {...chrome} center={<QueryState message="Opening the agent session." />} />;
  }
  if (agent === undefined && departure !== undefined) {
    return (
      <Shell
        {...chrome}
        center={(
          <AgentDeparted
            departure={departure}
            machineNames={machineNamesFromFeeds(liveSnapshot.feeds)}
            processPanel={<KillProcessReport occurrenceId={departure.occurrenceId} variant="departure" />}
            onBackToBoard={() => void navigate({ to: "/" })}
          />
        )}
      />
    );
  }
  if (agent === undefined || machineFeed === undefined || leaseState === undefined) {
    return (
      <Shell
        {...chrome}
        center={<QueryState message={waitingForBoundSession ? "Opening the agent session." : "Waiting for the spawned occurrence to appear in the live roster."} />}
      />
    );
  }
  const preSessionCenter = renderPreSessionAgentCenter({
    machineNames: machineNamesFromFeeds(liveSnapshot.feeds),
    agent,
    kill: startingKill,
    onKill: killStartingAgent,
    normalKill,
    forget: startingForget,
    onForget: forgetStartingAgent,
    machineFeed,
    leaseState,
    leaseTransport,
    sendTransport,
    terminalPane,
    stopControl,
    canAct,
    phase,
    occurrenceSendRecords,
    phoneBack: phoneBackFor(navigate, needsYouForDisplay(fleetQuery.data), null),
  });
  return (
    <LiveAgents snapshot={liveSnapshot}>
      <Shell
        {...chrome}
        center={<OwnCardContext value={ownCard}>{preSessionCenter.element}</OwnCardContext>}
        phoneFullScreen={preSessionCenter.fullScreen}
      />
    </LiveAgents>
  );
}

export function AgentPage(): React.JSX.Element {
  // Asked for now, so a Kill confirmation already knows the terminal it would close.
  useTerminalView();
  const location = useLocation();
  const navigate = useNavigate();
  const { sessionId } = useParams({ from: "/_authenticated/agents/$sessionId" });
  const routeSearch = useSearch({ from: "/_authenticated/agents/$sessionId" });
  const routeSelection = selectionFromRoute(sessionId, routeSearch);
  const overviewViewRequested = isOverviewView(location.searchStr);
  const fleetQuery = useFleetSnapshot();
  const auth = useOptionalAuth();
  const paneSnapshot = fleetQuery.data === undefined
    ? undefined
    : displayForSnapshot(fleetQuery.data).picture;
  // The route is resolved once, following a session replacement in the same pane, and every hook
  // below reads this one row, so no action can address the old launch or a different one (CAI-2219).
  const { routeTarget, paneAgent, actionSelection, terminalAgent, paused, ownCard } = useAgentRouteTarget(
    paneSnapshot,
    routeSelection,
    navigate,
    routeSearch.view,
    routeSearch,
  );
  useRememberAgentsView(sessionAgentsViewTarget(paneAgent, overviewViewRequested));
  const paneMachineFeed = feedOfAgentMachine(paneSnapshot, paneAgent);
  const phase = paneActPhase(fleetQuery.data, paneAgent, paused?.shown);
  const mayAct = phase === "live";
  const transportUnauthenticated = fleetQuery.data?.transport.state === "unauthenticated";
  const expandedGroupIds = useFleetUiStore((state) => state.expandedGroupIds);
  const toggleGroup = useFleetUiStore((state) => state.toggleGroup);
  const railGroups = useRailGroups();
  useNewGroupClosesWithPage();
  const railWidthControls = useRailWidthControls();
  const leaseTransport = useLeaseTransport();
  const sendTransport = useSendTransport();
  const answerTransport = useAnswerTransport();
  const leaseKeys = sessionLeaseKeys(fleetQuery.data?.agents ?? []);
  const leaseQueries = useLeaseStates(leaseKeys);
  const leaseStates = leaseStateMap(leaseKeys, leaseQueries);
  const paneLeaseState = paneAgent === null
    ? undefined
    : leaseStates.get(`${paneAgent.machine}\u0000${paneAgent.sessionId}`);
  const activeLeaseKey = paneAgent === null
    || paneAgent.isParentStub === true
    || paneMachineFeed === undefined
    || paneLeaseState === undefined
    ? null
    : { nodeId: paneAgent.machine, sessionId: paneAgent.sessionId };
  useLeaseKeepalive(activeLeaseKey);
  useLegacyInputClaim(activeLeaseKey, sendTransport.takeoverAvailable?.() === false, agentFeedIfActable(paneAgent, mayAct), overviewViewRequested);
  const stopControl = useStopControl({
    agent: paneAgent, leaseState: paneLeaseState, guardedStopAvailable: paneMachineFeed?.guardedStop === true,
    ...stopKeyboardTarget(paneAgent ?? paused?.shown),
  }, sendTransport);
  const { handleSendKeys, handlePaste } = usePaneKeySenders(paneAgent, paneLeaseState, sendTransport, mayAct);
  const terminalPane = useTerminalPane({
    nodeId: terminalAgent?.machine ?? "",
    sessionId: terminalAgent?.sessionId ?? "",
    paneId: terminalAgent?.paneId ?? "",
    ...nativePaneDimensions(terminalAgent),
    url: resolveSidecarWebSocketUrl(),
    ...(auth?.token === undefined ? {} : { token: auth.token }),
    ...(auth?.accessSession === true ? { credentialless: true } : {}),
    enabled: paneAgent !== null
      && phase !== "finished"
      && transportUnauthenticated !== true,
    machineReady: mayAct && machineCanStreamPanes(paneMachineFeed),
    inputPaused: paused?.machineWaiting === true,
    onSendKeys: handleSendKeys,
    onPaste: handlePaste,
    ...(paneLeaseState === undefined ? {} : { leaseState: paneLeaseState }),
    harness: terminalAgent?.harness,
    noticesApart: true,
  });
  const sendRecordAgent = actionRow(fleetQuery.data, actionSelection);
  const selectedSendRecords = useSendRecords(sendRecordAgent === null
    ? null
    : { nodeId: sendRecordAgent.machine, sessionId: sendRecordAgent.sessionId });
  const answerRecordKey = sendRecordAgent === null || sendRecordAgent.questionId === null
    ? null
    : {
        nodeId: sendRecordAgent.machine,
        sessionId: sendRecordAgent.sessionId,
        agentId: sendRecordAgent.id,
        questionId: sendRecordAgent.questionId,
      };
  const selectedAnswerRecord = useAnswerRecord(answerRecordKey);
  const sessionKillTarget = useMemo(
    () => (sendRecordAgent === null ? null : killTargetForAgent(sendRecordAgent)),
    [sendRecordAgent],
  );
  const sessionKillKey = useMemo(
    () => (sessionKillTarget === null
      ? null
      : { nodeId: sessionKillTarget.nodeId, sessionId: sessionKillTarget.sessionId }),
    [sessionKillTarget],
  );
  const killControl = useKillConfirmation(
    sessionKillTarget,
    sessionKillKey,
    sessionKillKey === null ? undefined : leaseStates.get(`${sessionKillKey.nodeId}\u0000${sessionKillKey.sessionId}`),
  );

  const navigateToAgent = agentNavigator(navigate);

  if (fleetQuery.isPending) {
    return <Shell center={<QueryState message="Loading fleet state." />} />;
  }

  if (fleetQuery.isError) {
    return <Shell center={<QueryState error message="Fleet state is unavailable." />} />;
  }

  const snapshot = displayForSnapshot(fleetQuery.data).picture;
  if (snapshot.transport.state === "unauthenticated") {
    return (
      <UnauthenticatedState
        reason={snapshot.transport.reason}
        onSignInAgain={() => {
          auth?.forgetToken?.();
          void navigate({
            to: "/login",
            search: { redirect: loginRedirectTarget(location.href) },
            replace: true,
          });
        }}
      />
    );
  }
  const selectedAgent = paneAgent;
  const selectedDeparture = routeTarget?.kind === "departed" ? routeTarget.departure : null;
  const redirect = overviewRedirect(overviewViewRequested && paused?.machineWaiting !== true, selectedAgent, snapshot);
  if (redirect !== null) {
    return redirect;
  }
  const overviewCard = headedOverviewCard(selectedAgent, snapshot.agents);
  const selectedLeaseState = selectedAgent === null
    ? undefined
    : leaseStates.get(`${selectedAgent.machine}\u0000${selectedAgent.sessionId}`);

  const attentionItems = needsYouForDisplay(fleetQuery.data);
  const center = renderAgentCenter({
    hostTransportState: snapshot.transport.state,
    machineNames: machineNamesFromFeeds(snapshot.feeds),
    sessionId,
    selectedAgent,
    selectedDeparture,
    paused,
    selectedMachineFeed: paneMachineFeed,
    selectedLeaseState,
    leaseTransport,
    sendTransport,
    answerTransport,
    answerRecord: selectedAnswerRecord,
    killControl,
    terminalPane,
    stopControl,
    sends: selectedSendRecords,
    phase,
    onBackToBoard: () => {
      void navigate({ to: "/" });
    },
    phoneBack: phoneBackFor(navigate, attentionItems, selectedAgent?.sessionId ?? null),
  });

  return (
    <LiveAgents snapshot={snapshot}>
      <Shell
        {...fleetShellChrome({
          snapshot,
          attentionItems,
          selection: rowSelectionOf(selectedAgent),
          expandedGroupIds,
          railWidthControls,
          onAgentSelect: navigateToAgent,
          onPreSessionSelect: preSessionNavigator((target) => void navigate(target)),
          onGroupToggle: (groupId) => toggleGroup(groupId),
          railGroups,
          headerNote: overviewCard === null ? undefined : (
            <Link
              className="text-step--1 text-ink-2 underline decoration-border-strong underline-offset-4 hover:text-accent"
              hash={overviewCard}
              to="/"
            >
              lanes overview
            </Link>
          ),
          agentMenuItems: overviewCard === null ? [] : [{
            label: "Lanes overview",
            onSelect: () => {
              void navigate({ to: "/", hash: overviewCard });
            },
          }],
        })}
        center={<OwnCardContext value={ownCard}>{center.element}</OwnCardContext>}
        phoneFullScreen={center.fullScreen}
      />
    </LiveAgents>
  );
}
