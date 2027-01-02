import { AgentActionConfirmation } from "../../../shared/components/AgentActionConfirmation.tsx";
import { useCoarsePointer } from "../../../shared/coarsePointer.ts";
import { usePaneHeightHold } from "../../../shared/usePaneHeightHold.ts";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import { Square } from "lucide-react";

import type { AnswerRecord } from "../../answer/index.ts";
import { NOT_CONNECTED_NOTICE, NOT_SENT_NOTICE, STOP_UNCONFIRMED_NOTICE } from "../../keyboard/index.ts";
import {
  createUnclaimedLeaseState,
  type LeaseState,
} from "../../lease/index.ts";
import { encodedBatch, CancelWaitingContext, type CancelReply, type CanceledSend, type ClearLineReply } from "../../send/index.ts";
import {
  AttachImageButton,
  AttachmentStrip,
  imageSubmitRefusal,
  useComposerImages,
  type HeldSendStore,
} from "./PromptAttachments.tsx";
import { formatAsOf, machineUnavailablePredicate } from "../../../shared/chromeFormat.js";
import { beginLayoutMove } from "../../../shared/layoutSettling.ts";
import { useLayoutRange } from "../../../shared/layoutRange.ts";
import { isSlashPrompt, promptDeliveryChoices, type PromptDeliveryChoices, type PromptDeliveryTakenAt, type PromptDeliveryWay } from "@cairn/contract";
import { Button, Popover, PopoverContent, PopoverTrigger } from "../../../shared/ui/index.ts";
import type {
  AgentRow,
  FeedState,
  FleetTransportState,
  MachineFeed,
} from "../../../shared/fleet/model.js";
import {
  killControlState,
  ownershipControlsAvailable,
  heldLeaseReconnecting,
  formatTerminalAge,
  keyboardDisabledHint,
  promptComposerState,
  promptComposerDisabledReason,
  shouldRenderDidNotTake,
  type AgentQuestion,
  type KillEvidence,
  type KillState,
  type RecentSend,
  sendSubmissionSucceeded,
  ANSWER_PLACEHOLDER,
  ANSWER_SUBMIT_LABEL,
  QUESTION_CHANGED_NOTICE,
  type PromptSubmit,
  composerRouteFor,
  composerSubmitFor,
  draftRouteChanged,
  terminalStateLine,
  latestSendOutcomeLine,
  apiErrorRetryNotice,
  type TerminalConnectionState,
  type SendOutcomeLine,
} from "../surfaceState.js";
import { lineageLabel, machineLabel } from "../identityText.js";
import { markedRole } from "../../../shared/fleet/roleMarks.ts";
import { agentWord, isOpenSwitch, isReadyWithoutSession, restartCosts, showsCodexSpeed, StatusWordBadge, switchReading, unsaidText } from "../../fleet/index.ts";
import { launchLineForRow, launchTitleForRow } from "../../../shared/fleet/launchText.js";
import { stopsWithInterrupt } from "../../../shared/fleet/inputReading.ts";
import {
  INPUT_UNKNOWN_COMPOSER_NOTICE,
  inputUnknownDetail,
  inputUnknownShortReason,
} from "../../../shared/fleet/inputUnknownCopy.ts";
import { isQuietInputUnknown } from "../../../shared/fleet/model.ts";
import { QuestionBox, useAnswerForm, type AnswerFormInput } from "./QuestionBox.tsx";
import { SlashCommandPicker, filterSlashCommands, slashCommandOptionId } from "./SlashCommandPicker.tsx";
import { mergeSlashCommands, slashTokenFromPrompt } from "../slashCommands.ts";
import { claimComposerDraft, composerPaneKey, settleLostPhoto, useComposerDraft, type ComposerDraft, type PaneOccupant } from "../composerDrafts.ts";
import { PHOTO_NOT_ADDED } from "../photoNote.ts";
import { useComposerHeightControls } from "../state/useComposerHeightStore.ts";
import { ComposerResizeHandle } from "./ComposerResizeHandle.tsx";
import { useComposerLayoutRoom } from "./useComposerLayoutRoom.ts";
import { AgentTopBar } from "./AgentTopBar.tsx";
import { AgentViewRow, type AgentView } from "./AgentViewRow.tsx";
import { AgentCommandControls } from "./AgentCommandControls.tsx";
import { AgentModelControl, type ModelSwitchOffer } from "./AgentModelControl.tsx";
import { restartSubjectOf, useAgentRestart } from "../../restart/index.ts";
import { commandDisabledReason, type CommandActions, type CompactControl } from "../commandRun.ts";
import { AgentEffortControls, effortControlsSupported, effortInputIsSafe, type SendEffortKey } from "./AgentEffortControls.tsx";
import { terminalName, useTerminalView } from "../../../shared/fleet/terminals.ts";
import { CanceledDraftsNotice, InputLineNotice } from "./InputLineNotice.tsx";
import { cancelSends, discardCanceled, editCanceled } from "../canceledSends.ts";
import { TerminalFailureNotice, type TerminalConnectionFailure } from "../../../shared/ui/terminal-failure-notice.tsx";
import "./AgentSurface.css";
import { readAgentView, readToolCalls, saveAgentView, saveToolCalls } from "../state/agentViewPreferences.ts";
import type { KeyboardStateStore } from "../../keyboard/index.ts";
import {
  composerRequestsSubmit,
  composerRequestsStop,
  keyboardOutcomeNotice,
  isStopNotice,
  NOTICE_VISIBLE_MS,
  noticeExpired,
  visibleKeyboardOutcome,
} from "../stopControl.ts";
import { usesGuardedStop } from "../useStopControl.ts";

type KeyboardOutcome = ReturnType<KeyboardStateStore["lastOutcome"]>;
export type { KillEvidence } from "../surfaceState.js";

export interface TerminalFrameProps {
  frameState: TerminalConnectionState;
  droppedOutput: boolean;
  paneContent: ReactNode;
  protocolError: TerminalConnectionFailure | string | null;
  /** The stream has failed long enough for the page to show the failure; `onRetry` reopens it. */
  notConnected?: boolean;
  onRetry?: () => void;
  resetReason?: string | undefined;
  scrollbackLabel?: string | undefined;
  keyboardDisabledReason?: string | null;
  keyboardRefusalReason?: string | null;
  /** The Chat side of the Terminal and Chat switcher; if absent, the frame shows the terminal alone. */
  chat?: TerminalChat | null | undefined;
}

/** The terminal as the surface takes it: the frame's props, plus what the surface places itself. */
interface SurfaceTerminal extends TerminalFrameProps {
  /** The phone's touch key row, drawn below the terminal in Terminal view. */
  keyRow?: ReactNode;
}

interface TerminalChatControls {
  /** True while the Chat side is shown. */
  readonly active: boolean;
  readonly showTerminal: () => void;
  /** The switcher's Tool calls toggle: true shows each tool call, false leaves a marker per run. */
  readonly toolCalls: boolean;
  readonly showToolCalls: () => void;
}

export interface TerminalChat {
  /** The Chat tab's text, which names a chat that cannot be read. */
  readonly tabLabel: string;
  readonly render: (controls: TerminalChatControls) => ReactNode;
  /** Overrides the device preference for a story or test. */
  readonly initialView?: "terminal" | "chat" | undefined;
  /** Overrides the device preference for a story or test. */
  readonly initialToolCalls?: boolean | undefined;
  /** False when the chat cannot be read; omitted means true. */
  readonly available?: boolean | undefined;
}

/** Which side of the agent page shows, and whether the chat lists each tool call. */
interface AgentViewState {
  readonly switcherId: string;
  readonly view: AgentView;
  readonly setView: (view: AgentView) => void;
  readonly toolCalls: boolean;
  readonly setToolCalls: (checked: boolean) => void;
}

function useAgentViewState(chat: TerminalChat | null | undefined): AgentViewState {
  const [preferredView, updatePreferredView] = useState<AgentView>(() => chat?.initialView ?? readAgentView());
  const [toolCalls, updateToolCalls] = useState(() => chat?.initialToolCalls ?? readToolCalls());
  const [unavailableChatSelected, setUnavailableChatSelected] = useState(false);
  const switcherId = useId().replaceAll(":", "");
  const hasChat = chat !== null && chat !== undefined;
  const readable = hasChat && chat.available !== false;
  // An explicit visit can show why Chat is unavailable; recovery clears that temporary visit.
  if ((readable || !hasChat) && unavailableChatSelected) {
    setUnavailableChatSelected(false);
  }
  const view = hasChat && (readable || unavailableChatSelected) ? preferredView : "terminal";
  const setView = (nextView: AgentView): void => {
    saveAgentView(nextView);
    updatePreferredView(nextView);
    setUnavailableChatSelected(!readable && nextView === "chat");
  };
  const setToolCalls = (checked: boolean): void => {
    saveToolCalls(checked);
    updateToolCalls(checked);
  };
  return { switcherId, view, setView, toolCalls, setToolCalls };
}

interface SurfaceTopBarProps {
  agent: AgentRow;
  machineNames: AgentSurfaceBaseProps["machineNames"];
  nameHeading?: React.ReactNode;
  currentUser: string;
  leaseOwner: string | null;
  leaseState?: LeaseState | undefined;
  killState: KillState;
  onKillRequest?: (() => void) | undefined;
  killAvailable?: boolean | undefined;
  killBusy?: boolean | undefined;
  takeoverAvailable?: boolean | undefined;
  controlsHeld?: boolean | undefined;
}


interface PromptInputProps {
  onCancelWaiting?: AgentSurfaceProps["onCancelWaiting"];
  pageRef: RefObject<HTMLDivElement | null>;
  /** This agent's unsent text and images, kept while another agent is open. */
  draft: ComposerDraft;
  /** Runs on every edit, so the agent shown becomes the draft's owner. */
  onDraftEdit: () => void;
  occupant: PaneOccupant;
  /** True only once the machine's status has said it takes no images. */
  machineTakesNoImages: boolean;
  questionWaiting: boolean;
  agentKind?: AgentRow["agentKind"];
  /** True only while the agent is live, working, and answering no open question. */
  agentWorking?: boolean | undefined;
  machineOs?: MachineFeed["os"];
  customCommands?: AgentRow["slashCommands"];
  feedState: FeedState;
  leaseOwner: string | null;
  leaseState?: LeaseState | undefined;
  currentUser: string;
  takeoverAvailable?: boolean | undefined;
  onSubmit?: PromptSubmit | undefined;
  /** Where a send goes now; a draft last edited for another route is held back. */
  sendRoute: string;
  /** Offered only on the ordinary prompt route to a machine and sidecar that both take images. */
  attachmentsAvailable?: boolean | undefined;
  /** Looks up a held message, to check whether it was refused before anything was typed. */
  sendStore?: HeldSendStore | undefined;
  placeholder?: string | undefined;
  /** Replaces the send button's label while the lease is yours. */
  submitLabel?: string | undefined;
  successNotice?: string | undefined;
  sentToPane: boolean;
  /** The send's own outcome already shows, so the composer adds no second "Sent". */
  outcomeShown: boolean;
  noticeTarget: HTMLElement | null;
  unavailableReason?: string | undefined;
  onClearLine?: AgentSurfaceProps["onClearLine"];
  terminalRegion: HTMLDivElement | null;
  keyboardOutcome: KeyboardOutcome | null;
  stopIsPending: boolean;
  stopIsVisible: boolean;
  /** Drawn but disabled while the keyboard is off, so the composer row keeps its place. */
  stopIsDrawn?: boolean | undefined;
  onStop?: (() => boolean) | undefined;
  /** The phone sizes the text box to its text; wider screens give it the drag handle's height. */
  phone: boolean;
  /** The terminal view shows no box; it stays mounted for its draft and notices. */
  boxHidden: boolean;
  /** Called when an image is added while the box is out of sight. */
  onShowBox: () => void;
}

function handleSlashPickerKeyDown(
  keyboardEvent: KeyboardEvent<HTMLTextAreaElement>,
  filteredSlashCommands: readonly string[],
  activeSlashCommandIndex: number,
  updateActiveSlashCommandIndex: (updater: (currentIndex: number) => number) => void,
  closeSlashPicker: () => void,
  selectSlashCommand: (command: string) => void,
): boolean {
  if (keyboardEvent.key === "ArrowDown") {
    keyboardEvent.preventDefault();
    updateActiveSlashCommandIndex((currentIndex) => (
      filteredSlashCommands.length === 0
        ? 0
        : (currentIndex + 1) % filteredSlashCommands.length
    ));
    return true;
  }
  if (keyboardEvent.key === "ArrowUp") {
    keyboardEvent.preventDefault();
    updateActiveSlashCommandIndex((currentIndex) => (
      filteredSlashCommands.length === 0
        ? 0
        : (currentIndex - 1 + filteredSlashCommands.length) % filteredSlashCommands.length
    ));
    return true;
  }
  if (keyboardEvent.key === "Escape") {
    keyboardEvent.preventDefault();
    closeSlashPicker();
    return true;
  }
  if (keyboardEvent.key === "Enter" && !keyboardEvent.shiftKey) {
    const activeCommand = filteredSlashCommands[activeSlashCommandIndex];
    if (activeCommand !== undefined) {
      keyboardEvent.preventDefault();
      selectSlashCommand(activeCommand);
      return true;
    }
  }
  return false;
}

interface PromptKeyDownOptions {
  keyboardEvent: KeyboardEvent<HTMLTextAreaElement>;
  prompt: string;
  stopIsVisible: boolean;
  stopIsPending: boolean;
  onStop?: (() => boolean) | undefined;
  showSlashPicker: boolean;
  filteredSlashCommands: readonly string[];
  activeSlashCommandIndex: number;
  updateActiveSlashCommandIndex: (updater: (currentIndex: number) => number) => void;
  closeSlashPicker: () => void;
  selectSlashCommand: (command: string) => void;
  submitPrompt: () => void;
}

function handlePromptKeyDown(options: PromptKeyDownOptions): void {
  const {
    keyboardEvent,
    prompt,
    stopIsVisible,
    stopIsPending,
    onStop,
    showSlashPicker,
    filteredSlashCommands,
    activeSlashCommandIndex,
    updateActiveSlashCommandIndex,
    closeSlashPicker,
    selectSlashCommand,
    submitPrompt,
  } = options;
  if (stopIsVisible && !stopIsPending && composerRequestsStop(prompt, keyboardEvent)) {
    keyboardEvent.preventDefault();
    onStop?.();
    return;
  }

  if (showSlashPicker && handleSlashPickerKeyDown(
    keyboardEvent,
    filteredSlashCommands,
    activeSlashCommandIndex,
    updateActiveSlashCommandIndex,
    closeSlashPicker,
    selectSlashCommand,
  )) {
    return;
  }

  if (!composerRequestsSubmit({
    altKey: keyboardEvent.altKey,
    ctrlKey: keyboardEvent.ctrlKey,
    isComposing: keyboardEvent.nativeEvent.isComposing,
    key: keyboardEvent.key,
    metaKey: keyboardEvent.metaKey,
    shiftKey: keyboardEvent.shiftKey,
  })) {
    return;
  }
  keyboardEvent.preventDefault();
  submitPrompt();
}

interface SlashCommandPickerState {
  slashDescriptions: ReadonlyMap<string, string>;
  activeSlashCommandIndex: number;
  closeSlashPicker: () => void;
  filteredSlashCommands: readonly string[];
  handlePromptChange: (nextPrompt: string) => void;
  replacePrompt: (nextPrompt: string) => void;
  selectSlashCommand: (command: string) => void;
  showSlashPicker: boolean;
  updateActiveSlashCommandIndex: Dispatch<SetStateAction<number>>;
}

function slashQueryFromPrompt(prompt: string): string | null {
  const slashToken = slashTokenFromPrompt(prompt);
  return slashToken === null ? null : slashToken.slice(1);
}

function promptKeepsDismissedSlashToken(prompt: string, dismissedSlashToken: string | null): boolean {
  return dismissedSlashToken !== null && prompt.startsWith(dismissedSlashToken);
}

function shouldOpenSlashPicker(
  agentKind: AgentRow["agentKind"],
  prompt: string,
  dismissedSlashToken: string | null,
): boolean {
  const slashToken = slashTokenFromPrompt(prompt);
  return agentKind !== undefined
    && slashToken !== null
    && !promptKeepsDismissedSlashToken(prompt, dismissedSlashToken);
}

function activeSlashCommandOptionId(
  showSlashPicker: boolean,
  filteredSlashCommands: readonly string[],
  activeSlashCommandIndex: number,
): string | undefined {
  if (!showSlashPicker) {
    return undefined;
  }
  const activeSlashCommand = filteredSlashCommands[activeSlashCommandIndex];
  return activeSlashCommand === undefined
    ? undefined
    : slashCommandOptionId(activeSlashCommand);
}

function useSlashCommandPicker(
  agentKind: AgentRow["agentKind"],
  prompt: string,
  setPrompt: Dispatch<SetStateAction<string>>,
  customCommands: AgentRow["slashCommands"],
  disabled: boolean,
): SlashCommandPickerState {
  const [slashPickerOpen, setSlashPickerOpen] = useState(false);
  const [activeSlashCommandIndex, setActiveSlashCommandIndex] = useState(0);
  const [dismissedSlashToken, setDismissedSlashToken] = useState<string | null>(null);
  const entries = mergeSlashCommands(agentKind, customCommands);
  const slashCommands = entries.map((entry) => entry.name);
  const slashDescriptions = new Map(entries.map((entry) => [entry.name, entry.description]));
  const slashQuery = slashQueryFromPrompt(prompt);
  const filteredSlashCommands = slashQuery === null
    ? []
    : filterSlashCommands(slashCommands, slashQuery);
  const slashCatalogKey = slashCommands.join("\0");
  const showSlashPicker = !disabled && slashPickerOpen && agentKind !== undefined && slashQuery !== null;

  useEffect(() => {
    setActiveSlashCommandIndex(0);
  }, [agentKind, slashQuery, slashCatalogKey]);

  useEffect(() => {
    if (disabled) setSlashPickerOpen(false);
  }, [disabled]);

  const replacePrompt = (nextPrompt: string): void => {
    setPrompt(nextPrompt);
    setDismissedSlashToken(null);
  };

  const selectSlashCommand = (command: string): void => {
    replacePrompt(`${command} `);
    setSlashPickerOpen(false);
    setActiveSlashCommandIndex(0);
  };

  return {
    slashDescriptions,
    activeSlashCommandIndex,
    closeSlashPicker: () => {
      setSlashPickerOpen(false);
      setDismissedSlashToken(slashTokenFromPrompt(prompt));
    },
    filteredSlashCommands,
    handlePromptChange: (nextPrompt: string): void => {
      const keepsDismissedToken = promptKeepsDismissedSlashToken(nextPrompt, dismissedSlashToken);
      setPrompt(nextPrompt);
      if (dismissedSlashToken !== null && !keepsDismissedToken) {
        setDismissedSlashToken(null);
      }
      setSlashPickerOpen(shouldOpenSlashPicker(agentKind, nextPrompt, dismissedSlashToken));
    },
    replacePrompt,
    selectSlashCommand,
    showSlashPicker,
    updateActiveSlashCommandIndex: setActiveSlashCommandIndex,
  };
}

interface KillConfirmProps {
  agent: AgentRow;
  feedState: FeedState;
  killState: KillState;
  evidence: KillEvidence;
  onCancel?: (() => void) | undefined;
  onConfirm?: (() => void) | undefined;
  readonly fallbackFocus: () => HTMLElement | null | undefined;
}

interface AgentSurfaceBaseProps {
  agent: AgentRow;
  /** Stands in for the plain heading, so the page can offer Rename beside the name. */
  nameHeading?: React.ReactNode;
  machineFeed: MachineFeed;
  machineNames?: ReadonlyMap<string, string> | undefined;
  currentUser: string;
  leaseOwner: string | null;
  leaseState?: LeaseState | undefined;
  terminal: SurfaceTerminal;
  question?: AgentQuestion | null;
  sends?: readonly RecentSend[];
  /** Clears the shown rows from the agent's input line; absent when clearing is unavailable. */
  onClearLine?: ((rows: readonly string[]) => Promise<ClearLineReply>) | undefined;
  /** Takes the named waiting messages back at the agent; absent when that is unavailable. */
  onCancelWaiting?: ((sendIds: readonly string[]) => Promise<CancelReply>) | undefined;
  /** The page's send store; without one a refused message is not brought back. */
  sendStore?: HeldSendStore;
  answerRecord?: AnswerRecord | undefined;
  /** freeText types the answer into the question's own text field instead of matching an option. */
  onAnswer?: (questionId: string, answer: string, freeText?: boolean, open?: boolean) => string | null | void;
  onSendPrompt?: PromptSubmit;
  onSendEffortKey?: SendEffortKey | undefined;
  /** Absent where the agent takes no session command. */
  onCommand?: CommandActions | undefined;
  compact?: CompactControl | undefined;
  /** Absent for a kind with no verified model switch. */
  modelSwitch?: ModelSwitchOffer | undefined;
  /** Whether the prompt composer offers images; the answer route never does. */
  attachmentsAvailable?: boolean;
  /** False until the page has connected, when input cannot take control. Omitted means true. */
  takeoverAvailable?: boolean;
  onKillCancel?: () => void;
  onKillConfirm?: () => void;
  onKillRequest?: () => void;
  machineWaiting?: boolean;
  hostTransportState?: FleetTransportState;
  controlsUnavailableReason?: string | undefined;
  /** Drawn but inert while the host is not answering, so Kill keeps its place and cannot be pressed. */
  controlsHeld?: boolean | undefined;
  sendHeld?: boolean | undefined;
  killAvailable?: boolean | undefined;
  /** A kill in flight from elsewhere or a refusal, in plain words; busy keeps Kill disabled. */
  killStatus?: { readonly notice: string; readonly busy: boolean } | null | undefined;
  showPrompt?: boolean | undefined;
  promptSlot?: ReactNode;
  promptSuccessNotice?: string | undefined;
  promptUnavailableReason?: string | undefined;
  keyboardOutcome?: KeyboardOutcome | null | undefined;
  keyboardPendingCount?: number | undefined;
  onStop?: (() => boolean) | undefined;
  /** The phone's back control; wider screens leave the agent through the rail instead. */
  onBack?: (() => void) | undefined;
  /** How many other agents need the operator, shown on the back control. */
  backCount?: number | undefined;
}

export type AgentSurfaceKillProps =
  | {
      killState?: "idle";
      killEvidence?: never;
    }
  | {
      killState: "confirming";
      killEvidence: KillEvidence;
    }
  | {
      killState: "ending";
      killEvidence?: KillEvidence;
    }
  | {
      killState: "did-not-take";
      killEvidence: KillEvidence;
    };

export type AgentSurfaceProps = AgentSurfaceBaseProps & AgentSurfaceKillProps;

function legacyLeaseState(leaseOwner: string | null, currentUser: string): LeaseState {
  if (leaseOwner === null) {
    return createUnclaimedLeaseState();
  }

  if (leaseOwner === currentUser) {
    return {
      ...createUnclaimedLeaseState(),
      kind: "yours",
      ownerId: leaseOwner,
    };
  }

  return {
    ...createUnclaimedLeaseState(),
    kind: "held-by-someone-else",
    ownerId: leaseOwner,
  };
}

function InputReadingNotice({ agent }: { agent: AgentRow }): React.JSX.Element | null {
  if (agent.assignment !== "unknown" || agent.feed !== "live") {
    return null;
  }
  const reason = agent.inputUnknownReason;
  const quiet = isQuietInputUnknown(reason);
  const detail = inputUnknownDetail(reason, agent.agentKind);
  return (
    <p
      className={`pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] content-center ${quiet ? "text-ink-3" : "text-caution"}`}
      data-input-unknown={reason}
      role="status"
      tabIndex={0}
      title={quiet ? detail : `${detail} ${INPUT_UNKNOWN_COMPOSER_NOTICE}`}
    >
      {quiet ? inputUnknownShortReason(reason) : "Sending may answer a hidden prompt"}
    </p>
  );
}

function FeedNotice({ machineFeed, machineNames }: Pick<AgentSurfaceBaseProps, "machineFeed" | "machineNames">): React.JSX.Element | null {
  if (machineFeed.feed === "live") {
    return null;
  }
  const state = machineFeed.unavailable === undefined
    ? `feed ${machineFeed.feed}`
    : machineUnavailablePredicate(machineFeed, machineFeed.unavailable);
  return (
    <p className="text-caution" role="status" title={`${machineLabel(machineFeed.machine, machineNames)} ${state} ${formatAsOf(machineFeed.since)}. These are last-known values.`}>
      Machine feed {machineFeed.feed}
    </p>
  );
}

function renderQuietLabel(label: string, feed: FeedState): React.JSX.Element | null {
  if (label.length === 0) {
    return <span data-agent-feed={feed} />;
  }
  return (
    <span className={`min-w-0 truncate ${feed === "live" ? "text-ink-2" : "text-caution"}`} data-agent-feed={feed}>
      {label}
    </span>
  );
}

/** Whether the shown agent heads lanes of its own; the page knows the roster, the surface does not. */
export const OwnCardContext = createContext(false);

// The status can wrap at narrow widths; a tap or Enter shows the full reading.
function StatusReadings({ agent, quietLabel: quiet }: { agent: AgentRow; quietLabel: string }): React.JSX.Element {
  const ownCard = useContext(OwnCardContext);
  const status = agentWord(agent, ownCard);
  // A waiting run shows its own age, not how long the terminal has been quiet.
  const quietLabel = status.run === undefined ? quiet : status.run.age;
  const detail = unsaidText(status, true);
  return (
    <Popover>
      <PopoverTrigger className="flex min-w-0 cursor-pointer items-center gap-1.5 text-left" data-ui-button="">
        <StatusWordBadge status={status} runAgeShown className="min-w-0 whitespace-normal wrap-break-word font-mono" />
        {renderQuietLabel(quietLabel, agent.feed)}
      </PopoverTrigger>
      <PopoverContent align="start" aria-label="Agent status" className="whitespace-normal wrap-break-word p-2 text-step--1">
        <p className="m-0 font-mono">{[status.word, quietLabel].filter(Boolean).join(", ")}</p>
        {detail === null ? null : <p className="m-0 text-ink-2">{detail}</p>}
      </PopoverContent>
    </Popover>
  );
}

/** The top bar in every range: who the agent is, what it is doing, and Kill. */
function SurfaceTopBar({
  agent,
  machineNames,
  nameHeading,
  currentUser,
  leaseOwner,
  leaseState,
  killState,
  onKillRequest,
  killAvailable = true,
  killBusy = false,
  takeoverAvailable = true,
  controlsHeld,
  onBack,
  backCount,
  wide,
  commands,
  notices,
}: SurfaceTopBarProps & {
  onBack?: (() => void) | undefined;
  backCount?: number | undefined;
  wide: boolean;
  commands: ReactNode;
  notices: ReactNode;
}): React.JSX.Element {
  const quietLabel = isReadyWithoutSession(agent) && agent.feed === "live"
    ? "no session yet"
    : formatTerminalAge(agent.quietSeconds, agent.feed, agent.asOf, agent.quietSecondsUnavailableReason);
  const displayedLeaseState = leaseState ?? legacyLeaseState(leaseOwner, currentUser);
  const controlsActive = agent.feed === "live" && ownershipControlsAvailable(displayedLeaseState) && controlsHeld !== true;
  return (
    <AgentTopBar
      onBack={onBack}
      backCount={backCount}
      wide={wide}
      name={nameHeading ?? <h1 className="m-0 font-semibold text-ink">{agent.name}</h1>}
      nameTitle={agent.name}
      status={<StatusReadings agent={agent} quietLabel={quietLabel} />}
      launch={`${machineLabel(agent.machine, machineNames)} · ${launchLineForRow(agent, { markEffortSource: true })}`}
      launchTitle={launchTitleForRow(agent)}
      role={markedRole(agent.role)}
      lineage={lineageLabel(agent, machineNames)}
      leaseState={displayedLeaseState.kind}
      commands={commands}
      kill={
        <div className="contents" inert={!controlsActive}>
          <OwnershipControls
            visible={controlsActive}
            leaseState={displayedLeaseState}
            killState={killState}
            killNotice={killControlState(agent.occurrenceId).notice}
            killAvailable={killAvailable}
            killBusy={killBusy}
            takeoverAvailable={takeoverAvailable}
            onKillRequest={onKillRequest}
          />
        </div>
      }
      notices={notices}
    />
  );
}

// Keep the control slot while a held lease reconnects so the pane does not refit.
function ownershipControlsShown(leaseState: LeaseState, takeoverAvailable: boolean): boolean {
  return leaseState.kind === "yours" || takeoverAvailable || heldLeaseReconnecting(leaseState);
}

/** Whether OwnershipControls draws the Kill button, so a notice about Kill shows only beside it. */
function killButtonDrawn({ leaseState, takeoverAvailable, killAvailable, killState }: {
  leaseState: LeaseState;
  takeoverAvailable: boolean;
  killAvailable: boolean;
  killState: KillState;
}): boolean {
  return killAvailable && killState !== "ending" && ownershipControlsShown(leaseState, takeoverAvailable);
}

interface OwnershipControlsProps {
  readonly visible: boolean;
  readonly leaseState: LeaseState;
  readonly killState: KillState;
  readonly killNotice: string | null;
  readonly killAvailable: boolean;
  readonly killBusy: boolean;
  readonly takeoverAvailable: boolean;
  readonly onKillRequest: (() => void) | undefined;
}

function OwnershipControls({
  visible,
  leaseState,
  killState,
  killNotice,
  killAvailable,
  killBusy,
  takeoverAvailable,
  onKillRequest,
}: OwnershipControlsProps): React.JSX.Element | null {
  return killButtonDrawn({ leaseState, takeoverAvailable, killAvailable, killState }) ? (
    <KillButton visible={visible} disabled={killNotice !== null || killBusy} onClick={killNotice === null ? onKillRequest : undefined} />
  ) : null;
}

function KillButton({ disabled, onClick, visible }: { disabled: boolean; onClick?: (() => void) | undefined; visible: boolean }): React.JSX.Element {
  return (
    <Button className={`min-h-11 min-w-11 border-border-strong bg-bg capitalize text-ink disabled:pointer-events-auto disabled:cursor-not-allowed ${visible ? "" : "invisible transition-none"}`} data-walk="agent-kill" data-touch-exempt="agent-header" disabled={disabled} onClick={onClick === undefined ? undefined : (event) => {
      event.currentTarget.focus();
      onClick();
    }} type="button" variant="outline">
      kill
    </Button>
  );
}

function TerminalFrame({
  paneContent,
  chat = null,
  notices,
  viewState,
  phone,
  regionRef,
  paneBoxRef,
}: Pick<TerminalFrameProps, "paneContent" | "chat"> & {
  regionRef: (region: HTMLDivElement | null) => void;
  paneBoxRef: RefObject<HTMLDivElement | null>;
  notices: ReactNode;
  viewState: AgentViewState;
  phone: boolean;
}): React.JSX.Element {
  const { switcherId, view, setView, toolCalls, setToolCalls } = viewState;
  return (
    <section className="relative grid min-h-0 grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)]" aria-label="Terminal">
      {notices}
      <PaneWithChat
        chat={chat}
        chatShown={chat !== null && view === "chat"}
        phone={phone}
        regionRef={regionRef}
        paneBoxRef={paneBoxRef}
        paneContent={paneContent}
        showTerminal={() => setView("terminal")}
        showToolCalls={() => setToolCalls(true)}
        switcherId={switcherId}
        toolCalls={toolCalls}
      />
    </section>
  );
}

/** The chat covers the pane rather than replacing it, so the terminal keeps its size and attach. */
function PaneWithChat({
  chat,
  chatShown,
  phone,
  regionRef,
  paneBoxRef,
  paneContent,
  showTerminal,
  showToolCalls,
  switcherId,
  toolCalls,
}: {
  chat: TerminalChat | null;
  chatShown: boolean;
  phone: boolean;
  regionRef: (region: HTMLDivElement | null) => void;
  paneBoxRef: RefObject<HTMLDivElement | null>;
  paneContent: ReactNode;
  showTerminal: () => void;
  showToolCalls: () => void;
  switcherId: string;
  toolCalls: boolean;
}): React.JSX.Element {
  // A touch screen keeps the terminal's size under a keyboard at any width, so it needs a box to hold.
  const holdsBox = useCoarsePointer() || phone;
  const terminalViewClass = [
    "h-full min-h-0",
    holdsBox ? "overflow-y-auto overscroll-contain" : "overflow-hidden",
    phone ? "" : "border border-border-strong",
  ].join(" ").trim();
  return (
    <>
      <div className="relative row-start-2 min-h-0 overflow-hidden" data-terminal-region="" ref={regionRef}>
        <div
          aria-hidden={chatShown ? true : undefined}
          aria-labelledby={chat === null ? undefined : `${switcherId}-terminal-tab`}
          className={chatShown ? `invisible ${terminalViewClass}` : terminalViewClass}
          data-terminal-view
          id={chat === null ? undefined : `${switcherId}-terminal-view`}
          inert={chatShown}
          role={chat === null ? undefined : "tabpanel"}
        >
          {/* One wrapper in every range, so crossing 640 px keeps the terminal mounted. */}
          <div className={holdsBox ? "h-full" : "contents"} data-terminal-pane-box={holdsBox ? "" : undefined} ref={paneBoxRef}>
            {paneContent}
          </div>
        </div>
        {phone ? <span className="pointer-events-none absolute end-1 bottom-1 z-10 hidden border border-border-strong bg-surface px-1 text-step--1 text-ink-2 in-data-more-below:block">More below</span> : null}
      </div>
      {chat === null ? null : (
        <div
          aria-labelledby={`${switcherId}-chat-tab`}
          className={chatShown ? "absolute inset-0 z-20 font-sans" : "hidden"}
          data-chat-view
          hidden={!chatShown}
          id={`${switcherId}-chat-view`}
          role="tabpanel"
        >
          {chat.render({ active: chatShown, showTerminal, showToolCalls, toolCalls })}
        </div>
      )}
    </>
  );
}

/** Answer mode has its own wording and no slash picker, since a slash answer is plain text. */
function composerModeProps(
  question: AgentQuestion | null,
  agentKind: AgentRow["agentKind"],
  promptSuccessNotice: string | undefined,
  attachmentsAvailable: boolean,
): Pick<PromptInputProps, "agentKind" | "placeholder" | "submitLabel" | "successNotice" | "attachmentsAvailable"> {
  if (question?.acceptsText !== true) {
    return { agentKind, successNotice: promptSuccessNotice, attachmentsAvailable };
  }
  return {
    agentKind: undefined,
    placeholder: ANSWER_PLACEHOLDER,
    submitLabel: ANSWER_SUBMIT_LABEL,
    successNotice: undefined,
    attachmentsAvailable: false,
  };
}

/** A pending read would leave its image behind, so the draft cannot be sent yet. */
function composerCanSend(images: Readonly<{ reading: boolean; hasImages: boolean }>, prompt: string): boolean {
  return !images.reading && (images.hasImages || prompt.trim().length > 0);
}

/**
 * One row in every range: the image button, the text box and Send, aligned to the text box's bottom
 * edge at any height. The phone sizes the box to its text; wider screens give it the handle's height.
 */
const COMPOSER_CLASSES = {
  phone: {
    form: "relative flex flex-wrap items-end gap-2 border-t border-border bg-bg px-3 py-2",
    column: "relative min-w-0 flex-1",
    textBox: "block max-h-40 w-full resize-none border border-border-strong bg-bg px-3 py-2 text-ink outline-accent",
    button: "min-h-11 min-w-11",
  },
  wide: {
    form: "relative flex flex-wrap items-end gap-2 bg-bg",
    // Drops the thumbnails' remove buttons below the drag handle's strip on the composer's top edge.
    column: "relative min-w-0 flex-1 [&>[data-prompt-attachments]]:pt-3",
    textBox: "block h-(--composer-text-height) min-h-10 w-full resize-none border border-border-strong bg-bg px-3 py-2 text-ink outline-accent pointer-coarse:max-h-[40dvh] pointer-coarse:min-h-[44px] pointer-coarse:supports-[field-sizing:content]:h-auto pointer-coarse:supports-[field-sizing:content]:[field-sizing:content]",
    button: "min-h-10 min-w-10 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]",
  },
};

function composerHeightStyle(height: number): CSSProperties {
  return { "--composer-text-height": `${String(height)}px` } as CSSProperties;
}

/** The current time, read again once a notice from `at` has been shown long enough. */
function useNoticeClock(at: string | undefined): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  // Before the paint, so a notice that ended while another agent was open does not flash.
  useLayoutEffect(() => {
    if (at === undefined) {
      return undefined;
    }
    setNowMs(Date.now());
    const endMs = Date.parse(at) + NOTICE_VISIBLE_MS;
    const remainingMs = endMs - Date.now();
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
      return undefined;
    }
    // A timer can fire a moment early, and nothing would ask again.
    const timeout = setTimeout(() => setNowMs(Math.max(Date.now(), endMs)), remainingMs);
    return () => clearTimeout(timeout);
  }, [at]);
  return nowMs;
}

/** Where the composer's own notice shows: a success beside the phone's Send button for a while, the rest with the other notices. */
function useSubmissionSlots({ notice, successNotice, submittedAt, phone, outcomeShown, sentToPane }: {
  notice: string | null;
  successNotice: string | undefined;
  submittedAt: string | undefined;
  phone: boolean;
  outcomeShown: boolean;
  sentToPane: boolean;
}): { sentInBox: boolean; rowNotice: string | null } {
  const expired = noticeExpired(submittedAt, useNoticeClock(submittedAt));
  if (notice === "Queued") {
    return { sentInBox: false, rowNotice: outcomeShown || sentToPane ? null : notice };
  }
  if (notice === null || notice !== successNotice) {
    return { sentInBox: false, rowNotice: notice };
  }
  return { sentInBox: phone && !expired, rowNotice: phone || expired || outcomeShown ? null : notice };
}

function composerStatusNotice(
  unavailableReason: string | undefined,
  rowNotice: string | null,
  photoLost: boolean,
): React.JSX.Element | null {
  // A queued question's line is not left to hide that a photo was lost.
  if (photoLost && unavailableReason !== undefined) {
    return <>{composerStatusNotice(unavailableReason, null, false)}{composerStatusNotice(undefined, PHOTO_NOT_ADDED, false)}</>;
  }
  const submissionNotice = rowNotice ?? (photoLost ? PHOTO_NOT_ADDED : null);
  if (unavailableReason !== undefined) {
    return <span className="text-step--1 text-caution" data-composer-status="" role="status" title={unavailableReason}>{unavailableReason}</span>;
  }
  return submissionNotice === null ? null : <span className="text-step--1 text-ink-3" data-composer-status="" data-outcome="" role="status" title={submissionNotice}>{submissionNotice}</span>;
}

function canControlStop(agent: AgentRow, leaseState: LeaseState | undefined, takeoverAvailable: boolean | undefined): boolean {
  return leaseState?.kind === "yours" || (usesGuardedStop(agent.agentKind) && takeoverAvailable === true);
}

/** Whether Stop has a place on this surface at all, before the keyboard's own reading. */
function stopHasPlace(agent: AgentRow, feedState: FeedState, leaseState: LeaseState | undefined, takeoverAvailable: boolean | undefined, onStop: (() => boolean) | undefined): boolean {
  return stopsWithInterrupt(agent) && feedState === "live" && canControlStop(agent, leaseState, takeoverAvailable) && onStop !== undefined;
}
function stopNotice(keyboardOutcome: KeyboardOutcome | null, pending: boolean, visible: boolean): ReactNode {
  if (!visible && !(keyboardOutcome?.kind === "accepted" && keyboardOutcome.notice !== undefined)) return null;
  const text = pending ? "Interrupt pending" : keyboardOutcome?.kind === "accepted" ? keyboardOutcomeNotice(keyboardOutcome) : null;
  return text === null ? null : (
    <span
      className={pending ? "text-ink-3" : "text-ok"}
      data-stop-status=""
      role="status"
      title={text}
    >
      {text}
    </span>
  );
}

function deliveryButtonTitle(way: PromptDeliveryWay, takenAt: PromptDeliveryTakenAt, isDefault: boolean): string {
  const base = way === "now"
    ? "Send immediately"
    : takenAt === "turn-end"
      ? "Queue until turn ends"
      : "Queue for next step";
  return isDefault ? `${base} (Enter)` : base;
}

function deliveryButtonLabel(way: PromptDeliveryWay): string {
  return way === "now" ? "Send now" : "Queue";
}

function PromptDeliveryButtons({
  choices,
  disabled,
  phone,
  sizeClass,
  submitLabel,
  onChoose,
}: Readonly<{
  choices: PromptDeliveryChoices | undefined;
  disabled: boolean;
  phone: boolean;
  sizeClass: string;
  submitLabel?: string | undefined;
  onChoose: (way: PromptDeliveryWay) => void;
}>): React.JSX.Element {
  if (choices === undefined) {
    return (
      <Button
        className={`${sizeClass} shrink-0 px-5 text-step-0 disabled:pointer-events-auto disabled:cursor-not-allowed`}
        data-walk="agent-send"
        disabled={disabled}
        type="submit"
      >
        {submitLabel ?? "Send"}
      </Button>
    );
  }
  return (
    <div className={phone ? "flex basis-full flex-wrap items-center justify-end gap-2" : "flex max-w-full shrink-0 flex-wrap items-center gap-2"}>
      {choices.ways.map((way) => {
        const isDefault = way === choices.defaultWay;
        return (
          <Button
            className={`${sizeClass} shrink-0 px-4 text-step-0 disabled:pointer-events-auto disabled:cursor-not-allowed`}
            data-delivery-default={isDefault ? "true" : undefined}
            data-delivery-way={way}
            data-walk={isDefault ? "agent-send" : `agent-send-${way}`}
            disabled={disabled}
            key={way}
            onClick={isDefault ? undefined : () => onChoose(way)}
            title={deliveryButtonTitle(way, choices.takenAt[way], isDefault)}
            type={isDefault ? "submit" : "button"}
            variant={isDefault ? "default" : "outline"}
          >
            {deliveryButtonLabel(way)}
          </Button>
        );
      })}
    </div>
  );
}

function activeDeliveryChoices(
  agentWorking: boolean,
  prompt: string,
  agentKind: AgentRow["agentKind"],
  machineOs: MachineFeed["os"],
  hasImages: boolean,
): PromptDeliveryChoices | undefined {
  return agentWorking && !isSlashPrompt(prompt) ? promptDeliveryChoices(agentKind, machineOs, hasImages) : undefined;
}

function resolveSubmissionDelivery(
  trimmedPrompt: string,
  chosenDelivery: PromptDeliveryWay | undefined,
  choices: PromptDeliveryChoices | undefined,
): PromptDeliveryWay | undefined {
  return isSlashPrompt(trimmedPrompt) ? undefined : (chosenDelivery ?? choices?.defaultWay);
}

function composerSubmissionNotice(delivery: PromptDeliveryWay | undefined, successNotice: string | undefined): string | null {
  return delivery === "queue" ? "Queued" : successNotice ?? null;
}

/** An image added while the box is out of sight opens its view, with the cursor in the box. */
function useShowBoxForImage(boxHidden: boolean, onShowBox: () => void, formRef: React.RefObject<HTMLFormElement | null>): () => void {
  const focusBox = useRef(false);
  useEffect(() => {
    if (boxHidden || !focusBox.current) return;
    focusBox.current = false;
    formRef.current?.querySelector("textarea")?.focus();
  }, [boxHidden, formRef]);
  return () => {
    if (!boxHidden) return;
    focusBox.current = true;
    onShowBox();
  };
}

const carriedPromptRoute = (route: string): true | undefined => (route === "prompt" ? true : undefined);

function PromptInput({
  pageRef,
  customCommands,
  draft,
  onDraftEdit,
  agentKind,
  agentWorking = false,
  machineOs,
  feedState,
  leaseOwner,
  leaseState,
  currentUser,
  takeoverAvailable,
  onSubmit,
  sendRoute,
  placeholder = "ask the agent to do something",
  submitLabel,
  successNotice,
  sentToPane,
  outcomeShown,
  noticeTarget,
  unavailableReason,
  keyboardOutcome,
  stopIsPending,
  stopIsVisible,
  stopIsDrawn = stopIsVisible,
  onStop,
  attachmentsAvailable = false,
  machineTakesNoImages,
  occupant,
  questionWaiting,
  sendStore,
  onClearLine,
  terminalRegion,
  onCancelWaiting,
  phone,
  boxHidden,
  onShowBox,
}: PromptInputProps): React.JSX.Element {
  const [submissionNotice, setSubmissionNotice] = useState<string | null>(draft.notice ?? null);
  useEffect(() => {
    draft.notice = undefined;
  }, [draft]);
  const [submittedAt, setSubmittedAt] = useState<string>();
  const [prompt, setPrompt] = useState(draft.text);
  const composerFormRef = useRef<HTMLFormElement>(null);
  const composerHeight = useComposerHeightControls(useComposerLayoutRoom(composerFormRef, phone ? "phone" : "wide"));
  const composerClasses = phone ? COMPOSER_CLASSES.phone : COMPOSER_CLASSES.wide;
  const composerState = promptComposerState({
    feed: feedState,
    leaseOwner,
    currentUser,
    leaseState,
    unavailableReason,
    takeoverAvailable,
  });
  const promptIsDisabled = composerState.inputDisabled;
  const {
    slashDescriptions,
    activeSlashCommandIndex,
    closeSlashPicker,
    filteredSlashCommands,
    handlePromptChange,
    replacePrompt,
    selectSlashCommand,
    showSlashPicker,
    updateActiveSlashCommandIndex,
  } = useSlashCommandPicker(agentKind, prompt, setPrompt, customCommands, promptIsDisabled);
  useEffect(() => {
    draft.text = prompt;
  }, [draft, prompt]);
  const showBoxForImage = useShowBoxForImage(boxHidden, onShowBox, composerFormRef);
  const images = useComposerImages({
    draft,
    pageRef,
    attachmentsAvailable: attachmentsAvailable && !promptIsDisabled,
    // A question takes no images even while its box is shut.
    refusesImages: questionWaiting || (!attachmentsAvailable && machineTakesNoImages),
    occupant,
    onRouteChosen: () => {
      onDraftEdit();
      settleLostPhoto(draft);
      draft.route = sendRoute;
    },
    onNotice: setSubmissionNotice,
    onAdded: showBoxForImage,
    sendStore,
    composerEmpty: prompt.length === 0,
    restoreText: setPrompt,
  });
  const cancelRef = useContext(CancelWaitingContext);
  const { setInputLine } = images;
  const [canceled, setCanceled] = useState(draft.canceled);
  useLayoutEffect(() => {
    draft.box = { write: setPrompt, notice: setSubmissionNotice, inputLine: setInputLine, canceled: setCanceled };
    setCanceled(draft.canceled);
    return () => { draft.box = undefined; };
  }, [draft, setInputLine]);
  useEffect(() => {
    if (cancelRef === null || onCancelWaiting === undefined) return undefined;
    cancelRef.current = (sends) => { cancelSends({ draft, sends, route: sendRoute, store: sendStore, request: onCancelWaiting }); };
    return () => { cancelRef.current = undefined; };
  }, [cancelRef, draft, onCancelWaiting, sendRoute, sendStore]);
  const activeSlashCommandId = activeSlashCommandOptionId(
    showSlashPicker,
    filteredSlashCommands,
    activeSlashCommandIndex,
  );

  const { hasImages } = images;
  const hasContent = composerCanSend(images, prompt);
  const deliveryChoices = activeDeliveryChoices(agentWorking, prompt, agentKind, machineOs, hasImages);
  const submitPrompt = (chosenDelivery?: PromptDeliveryWay): void => {
    if (promptIsDisabled || !hasContent) {
      return;
    }
    if (draftRouteChanged(draft.route, sendRoute)) {
      setSubmissionNotice(QUESTION_CHANGED_NOTICE);
      return;
    }
    const imageRefusal = imageSubmitRefusal(hasImages, attachmentsAvailable, sendRoute);
    if (imageRefusal !== null) {
      setSubmissionNotice(imageRefusal);
      return;
    }
    const trimmedPrompt = prompt.trim();
    const delivery = resolveSubmissionDelivery(trimmedPrompt, chosenDelivery, deliveryChoices);
    const submissionResult = onSubmit?.(trimmedPrompt, encodedBatch(images.attachments), delivery);
    if (typeof submissionResult === "string") {
      setSubmissionNotice(submissionResult);
      return;
    }
    if (!sendSubmissionSucceeded(submissionResult)) {
      setSubmissionNotice(onSubmit === undefined ? null : NOT_SENT_NOTICE);
      return;
    }
    setSubmissionNotice(composerSubmissionNotice(delivery, successNotice));
    setSubmittedAt(new Date().toISOString());
    onDraftEdit();
    settleLostPhoto(draft);
    draft.route = null;
    replacePrompt("");
    images.holdForSend(prompt.trim(), sendRoute, typeof submissionResult === "object" ? submissionResult.requestId : undefined);
  };


  const handleComposerKeyDown = (keyboardEvent: KeyboardEvent<HTMLTextAreaElement>): void => {
    handlePromptKeyDown({
      keyboardEvent,
      prompt,
      stopIsVisible,
      stopIsPending,
      onStop,
      showSlashPicker,
      filteredSlashCommands,
      activeSlashCommandIndex,
      updateActiveSlashCommandIndex,
      closeSlashPicker,
      selectSlashCommand,
      submitPrompt,
    });
  };

  const handleSubmit = (submitEvent: FormEvent<HTMLFormElement>): void => {
    submitEvent.preventDefault();
    submitPrompt();
  };

  const { sentInBox, rowNotice } = useSubmissionSlots({
    notice: submissionNotice,
    successNotice,
    submittedAt,
    phone,
    outcomeShown,
    sentToPane,
  });
  useEffect(() => {
    if (submissionNotice === "Queued" && (outcomeShown || sentToPane)) {
      setSubmissionNotice(null);
    }
  }, [submissionNotice, outcomeShown, sentToPane]);
  const showSent = sentToPane || (sentInBox && unavailableReason === undefined);
  const statusNotice = composerStatusNotice(unavailableReason, rowNotice, draft.photoLost);
  const slashPicker = showSlashPicker && agentKind !== undefined ? (
    <div className="absolute inset-x-0 bottom-[calc(100%+var(--spacing-2))] z-20">
      <SlashCommandPicker
        agentKind={agentKind}
        commands={filteredSlashCommands}
        descriptions={slashDescriptions}
        activeIndex={activeSlashCommandIndex}
        onSelect={selectSlashCommand}
      />
    </div>
  ) : null;
  const textareaProps = {
    "aria-controls": showSlashPicker ? "agent-slash-picker" : undefined,
    "aria-activedescendant": activeSlashCommandId,
    "aria-expanded": showSlashPicker,
    "aria-multiline": true,
    "aria-label": "Message to the agent",
    "data-walk": "agent-composer",
    "data-carried-draft": carriedPromptRoute(sendRoute),
    id: "agent-send-prompt",
    value: prompt,
    onChange: (changeEvent: React.ChangeEvent<HTMLTextAreaElement>) => {
      const nextPrompt = changeEvent.currentTarget.value;
      // Editing the draft is the operator choosing where it goes now.
      onDraftEdit();
      settleLostPhoto(draft);
      draft.route = nextPrompt.length === 0 ? null : sendRoute;
      handlePromptChange(nextPrompt);
    },
    onKeyDown: handleComposerKeyDown,
    onPaste: images.onPaste,
    placeholder,
    role: "combobox",
    disabled: promptIsDisabled,
  } as const;
  const actionButton = (
    <PromptDeliveryButtons
      choices={deliveryChoices}
      disabled={promptIsDisabled || !hasContent}
      onChoose={(way) => submitPrompt(way)}
      phone={phone}
      sizeClass={composerClasses.button}
      submitLabel={submitLabel}
    />
  );

  // One tree in every range, so crossing a range boundary keeps the text box and its draft.
  return (
    <form
      className={boxHidden ? "hidden!" : composerClasses.form}
      ref={composerFormRef}
      aria-label="Message to the agent"
      data-composer-layout="row"
      style={phone ? undefined : composerHeightStyle(composerHeight.height)}
      onSubmit={handleSubmit}
      onDragOver={images.onDragOver}
      onDrop={images.onDrop}
    >
      {phone ? null : <ComposerResizeHandle {...composerHeight} />}
      <ComposerInputLine
        inputLine={images.inputLine}
        onClear={onClearLine}
        onChange={setInputLine}
        terminal={boxHidden}
        region={terminalRegion}
      />
      <CanceledDraftsNotice
        className="order-first basis-full"
        canceled={canceled}
        onEdit={(sendId) => void editCanceled(draft, sendId)}
        onDiscard={(sendId) => discardCanceled(draft, sendId)}
      />
      <AttachImageButton
        visible={attachmentsAvailable}
        disabled={promptIsDisabled}
        sizeClass={composerClasses.button}
        onFiles={images.addImages}
        onOpen={images.openPicker}
      />
      <div className={composerClasses.column}>
        <AttachmentStrip attachments={images.attachments} disabled={promptIsDisabled} onRemove={(id) => {
          onDraftEdit();
          images.remove(id);
        }} />
        {slashPicker}
        <textarea
          {...textareaProps}
          className={composerClasses.textBox}
          rows={1}
        />
      </div>
      {stopIsDrawn ? (
        <button aria-label="stop agent" data-walk="agent-stop" type="button" disabled={stopIsPending || !stopIsVisible} onClick={onStop}>
          stop
        </button>
      ) : null}
      {phone ? (
        <span
          className={`shrink-0 self-center text-step--1 text-ink-3 ${showSent ? "" : "invisible"}`}
          data-prompt-sent={showSent ? "" : undefined}
          role={showSent ? "status" : undefined}
        >
          Sent
        </span>
      ) : null}
      {actionButton}
      {noticeTarget === null ? null : createPortal(
        <>
          {statusNotice}
          {images.refused.map((refused) => (
            <span className="min-w-0 max-w-1/5! truncate text-step--1 text-caution" data-outcome="" data-refused-send="" key={refused.requestId} role="status" title={`${refused.notice}: ${refused.text}`}>
              Not sent: {refused.text || "images"}
            </span>
          ))}
          {stopNotice(keyboardOutcome, stopIsPending, stopIsVisible)}
        </>,
        noticeTarget,
      )}
    </form>
  );
}

function ComposerInputLine({ inputLine, onClear, onChange, terminal, region }: {
  inputLine: React.ComponentProps<typeof InputLineNotice>["inputLine"] | undefined;
  onClear: React.ComponentProps<typeof InputLineNotice>["onClear"];
  onChange: React.ComponentProps<typeof InputLineNotice>["onChange"];
  terminal: boolean;
  region: HTMLDivElement | null;
}): ReactNode {
  if (inputLine === undefined) return null;
  const notice = (
    <InputLineNotice
      className={terminal ? "absolute inset-x-0 bottom-0 z-20 max-h-full overflow-y-auto border-t border-border bg-bg p-2" : "order-first basis-full"}
      inputLine={inputLine}
      onClear={onClear}
      onChange={onChange}
    />
  );
  if (!terminal) return notice;
  return region === null ? null : createPortal(notice, region);
}

/** Says which plain terminal ends with an agent that runs inside one. */
function ClosedTerminal({ machine, paneId }: Readonly<{ machine: string; paneId: string }>): React.JSX.Element | null {
  // A terminal that is still opening has no pane yet, so it matches no agent.
  const inside = useTerminalView()?.terminals.find((terminal) => terminal.nodeId === machine && terminal.paneId === paneId);
  return inside === undefined ? null
    : <p className="m-0 text-step--1 text-caution wrap-anywhere">{`This closes terminal ${terminalName(inside)}`}</p>;
}

function KillConfirm({
  agent,
  feedState,
  killState,
  evidence,
  onCancel,
  onConfirm,
  fallbackFocus,
}: KillConfirmProps): React.JSX.Element | null {
  if (feedState !== "live" || killState !== "confirming") {
    return null;
  }

  const folder = agent.cwd === undefined || agent.cwd === "" ? null : agent.cwd;
  return (
    <AgentActionConfirmation
      title={`Kill ${agent.name}?`}
      label="Kill confirmation"
      modal
      confirmText="Confirm"
      onCancel={onCancel}
      onConfirm={onConfirm}
      fallbackFocus={fallbackFocus}
    >
      {folder === null ? null : (
        <dl className="m-0 flex flex-wrap gap-x-3 text-step--1" data-kill-folder="">
          <dt className="text-ink-3">folder</dt>
          <dd className="m-0 font-mono text-ink wrap-anywhere">{folder}</dd>
        </dl>
      )}
      <ClosedTerminal machine={agent.machine} paneId={agent.paneId} />
      {evidence.previousAttempt === undefined ? null : (
        <p className="m-0 text-step--1 text-caution" data-kill-last-attempt="">{evidence.previousAttempt}</p>
      )}
    </AgentActionConfirmation>
  );
}

function KillDidNotTakeReport({
  agent,
  killState,
  feedState,
  evidence,
}: {
  agent: AgentRow;
  killState: KillState;
  feedState: FeedState;
  evidence: KillEvidence | undefined;
}): React.JSX.Element | null {
  if (evidence === undefined || !shouldRenderDidNotTake(killState, feedState, evidence)) {
    return null;
  }

  return (
    <p className="text-caution" data-outcome="" role="alert" title={`${agent.name} is still running after ${evidence.boundedWaitSeconds}s`}>
      Kill did not take
    </p>
  );
}

function KeyboardNotice({ terminal }: { terminal: SurfaceTerminal }): React.JSX.Element {
  const disabledReason = terminal.keyboardDisabledReason ?? null;
  const refusal = terminal.keyboardRefusalReason ?? null;
  const text = refusal === STOP_UNCONFIRMED_NOTICE ? refusal : disabledReason ?? refusal;
  const hasRefusalDetails = disabledReason === null && refusal !== null && !isStopNotice(refusal);
  return (
    <p className="text-caution pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] content-center" data-keyboard-hint="" role="status"
      tabIndex={text === null || hasRefusalDetails ? undefined : 0} title={hasRefusalDetails ? undefined : text ?? undefined}>
      {hasRefusalDetails ? (
        <Popover>
          <PopoverTrigger className="cursor-pointer underline underline-offset-2 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]">
            Keystroke refused
          </PopoverTrigger>
          <PopoverContent align="start" aria-label="Keystroke refusal" className="whitespace-normal wrap-break-word text-step--1">
            {refusal}
          </PopoverContent>
        </Popover>
      ) : text}
    </p>
  );
}

function TerminalConnectionNotice({ terminal }: { terminal: SurfaceTerminal }): React.JSX.Element {
  // Before the early return: a pane that flips to not connected and back must call the same hooks.
  const compact = useLayoutRange() !== "desktop";
  const failure = terminal.protocolError;
  if (terminal.notConnected === true && terminal.onRetry !== undefined) {
    return (
      <div data-terminal-state-line="" data-terminal-not-connected="" role="status" className="inline-flex max-w-[calc(100%-5rem)] items-center text-caution">
        <div className="min-w-0 truncate">
          <TerminalFailureNotice failure={typeof failure === "object" && failure !== null ? failure : {
            line: "The terminal is disconnected.",
            details: failure ?? "The stream from this machine is not open.",
          }} />
        </div>
        <Button className="ms-1 shrink-0" onClick={terminal.onRetry} size="sm" type="button" variant="outline">Retry</Button>
      </div>
    );
  }
  if (terminal.frameState === "detached" && failure !== null) {
    return typeof failure === "string"
      ? <span role="alert" className="text-caution">{failure}</span>
      : <TerminalFailureNotice failure={failure} />;
  }
  const reconnectDot = compact && (terminal.frameState === "resyncing" || terminal.frameState === "backing-off");
  const terminalState = terminalStateLine(reconnectDot ? "attached" : terminal.frameState, terminal.droppedOutput);
  return (
    <span data-terminal-state-line="" role="status" className="text-caution" title={reconnectDot ? "Reconnecting" : terminalState ?? undefined}>
      {reconnectDot ? (
        <>
          <span aria-hidden className={`inline-block size-2 rounded-full bg-caution ${terminalState === null ? "" : "me-1.5"}`} />
          <span className="sr-only">Reconnecting{terminalState === null ? null : " · "}</span>
        </>
      ) : null}
      {terminalState}
    </span>
  );
}

function useSendNoticeSlots(sends: readonly RecentSend[], { phone, showPrompt }: { phone: boolean; showPrompt: boolean }): {
  rowNotice: SendOutcomeLine | null;
  sentInComposer: boolean;
} {
  const latestOutcome = latestSendOutcomeLine(sends);
  const sendOutcome = noticeExpired(latestOutcome?.seenAt, useNoticeClock(latestOutcome?.seenAt)) ? null : latestOutcome;
  const sentInComposer = phone && showPrompt && sendOutcome?.text === "Sent";
  return { rowNotice: sentInComposer ? null : sendOutcome, sentInComposer };
}

function SurfaceNotices(props: AgentSurfaceProps & {
  sendOutcome: SendOutcomeLine | null;
  phone: boolean;
  /** Receives the row, where the composer and the question box put their notices too. */
  targetRef: (row: HTMLDivElement | null) => void;
}): React.JSX.Element {
  const {
    agent, currentUser, leaseOwner, leaseState, takeoverAvailable = true, killAvailable = true,
    killState = "idle", killStatus = null, sendOutcome, terminal,
  } = props;
  const displayedLeaseState = leaseState ?? legacyLeaseState(leaseOwner, currentUser);
  const canUseKill = agent.feed === "live" && ownershipControlsAvailable(displayedLeaseState);
  const killNotice = canUseKill && killButtonDrawn({ leaseState: displayedLeaseState, takeoverAvailable, killAvailable, killState })
    ? killControlState(agent.occurrenceId).notice
    : null;
  const retryNotice = apiErrorRetryNotice(agent, props.machineWaiting, undefined, props.hostTransportState);
  return (
    <div className={`${props.phone ? `${PHONE_NOTICES} ${EMPTY_GIVES_WAY}` : WIDE_NOTICES} invisible flex min-w-0 items-center gap-x-3 whitespace-nowrap text-step--1 has-[>:not(:empty)]:visible [&>*]:m-0 [&>:empty]:hidden`}
      aria-label="Agent notices" role="region" data-agent-notices="" ref={props.targetRef} tabIndex={props.phone ? 0 : undefined}>
      <InputReadingNotice agent={agent} />
      <span data-send-outcome-line="" data-outcome="" role="status" className="text-caution" title={sendOutcome === null ? undefined : [sendOutcome.text, sendOutcome.detail].filter((part) => part !== null).join(": ")}>
        {sendOutcome?.text}
      </span>
      {retryNotice === undefined ? null : <span data-api-error-retry="" role="status" className="text-caution" title={retryNotice}>{retryNotice}</span>}
      {props.machineWaiting === true ? null : <TerminalConnectionNotice terminal={terminal} />}
      <span data-epoch-reason={terminal.resetReason} role="status" className="text-caution" title={terminal.resetReason}>
        {terminal.resetReason === undefined ? null : "Screen reset"}
      </span>
      <span data-terminal-scrollback-label={terminal.scrollbackLabel === undefined ? undefined : ""} role="status" className="text-ink-3" title={terminal.scrollbackLabel}>
        {terminal.scrollbackLabel}
      </span>
      {props.machineWaiting === true ? null : <FeedNotice machineFeed={props.machineFeed} machineNames={props.machineNames} />}
      {agent.feed === "live" ? null : <span role="status" className="text-caution" title="Controls unavailable">Controls unavailable</span>}
      <KeyboardNotice terminal={terminal} />
      {killNotice === null ? null : <span className="text-caution" role="status" title={killNotice}>Kill unavailable</span>}
      {killStatus === null ? null : (
        <span className="text-caution" data-kill-status="" data-outcome="" role="status" title={killStatus.notice}>
          {killStatus.busy ? "Taking over to kill" : "Kill failed"}
        </span>
      )}
      {killAvailable && killState === "ending" && canUseKill && ownershipControlsShown(displayedLeaseState, takeoverAvailable) ? <span className="text-caution" role="status">Ending</span> : null}
      <KillDidNotTakeReport
        agent={agent}
        killState={props.killState ?? "idle"}
        feedState={agent.feed}
        evidence={props.killState === "did-not-take" ? props.killEvidence : undefined}
      />
    </div>
  );
}

/** True only once a status has said so; a feed that is away, or awaiting one, has not. */
function machineTakesNoImages(machineFeed: MachineFeed): boolean {
  return machineFeed.feed === "live" && machineFeed.promptAttachments !== true && machineFeed.promptAttachmentsAwaited !== true;
}

function agentSlashCommands(agent: AgentRow, machineFeed: AgentSurfaceProps["machineFeed"]): AgentRow["slashCommands"] {
  if (agent.agentKind === "codex" && agent.slashCommands !== undefined) return mergeSlashCommands(agent.agentKind, agent.slashCommands);
  const machineCommands = agent.agentKind === undefined ? undefined : machineFeed.slashCommands?.[agent.agentKind];
  return mergeSlashCommands(agent.agentKind, machineCommands, agent.slashCommands);
}

/** The handler's place, only where the page can ask the machine to take a message back. */
function offeredIf<Place>(request: unknown, place: Place): Place | null {
  return request === undefined ? null : place;
}

/** Where the message box shows. It takes rows from the terminal under the chat only, where nobody
 * sees the pane, so that size is not sent to the agent on each change of view. */
function useBoxPlace(hasChat: boolean, view: string, showPrompt: boolean): { boxHidden: boolean; boxShown: boolean } {
  const boxHidden = hasChat && view === "terminal";
  const takesRows = showPrompt && hasChat && view === "chat";
  useLayoutEffect(() => takesRows ? beginLayoutMove() : undefined, [takesRows]);
  return { boxHidden, boxShown: showPrompt && !boxHidden };
}

/** The place is kept while there is nothing to stop, so the header row never grows or shrinks for it. */
function headerStop(boxHidden: boolean, visible: boolean, pendingCount: number, press: (() => boolean) | undefined): { visible: boolean; pending: boolean; press: typeof press } | undefined {
  return boxHidden && press !== undefined ? { visible, pending: pendingCount > 0, press } : undefined;
}

export function AgentSurface(props: AgentSurfaceProps): React.JSX.Element {
  const cancelWaitingRef = useRef<((sends: readonly CanceledSend[]) => void) | undefined>(undefined);
  const {
    agent,
    currentUser,
    leaseOwner,
    leaseState,
    terminal,
    question = null,
    sends = [],
    answerRecord,
    onAnswer,
    takeoverAvailable,
    onKillRequest,
    onSendPrompt,
    attachmentsAvailable = false,
    controlsUnavailableReason,
    killAvailable = true,
    killStatus = null,
    showPrompt = true,
    promptSlot,
    promptSuccessNotice,
    promptUnavailableReason,
    keyboardOutcome = null,
    keyboardPendingCount = 0,
    onStop,
    onSendEffortKey,
    onCommand,
    compact,
    modelSwitch,
    onBack,
    backCount,
  } = props;
  const range = useLayoutRange();
  const phone = range === "phone";
  const viewState = useAgentViewState(terminal.chat);
  const pageRef = useRef<HTMLDivElement>(null);
  const regionRef = useRef<HTMLDivElement>(null);
  const [terminalRegion, setTerminalRegion] = useState<HTMLDivElement | null>(null);
  const attachRegion = useCallback((region: HTMLDivElement | null) => {
    regionRef.current = region;
    setTerminalRegion(region);
  }, []);
  const paneBoxRef = useRef<HTMLDivElement>(null);
  const hasChat = (terminal.chat ?? null) !== null;
  const chatShown = hasChat && viewState.view === "chat";
  const { boxHidden, boxShown } = useBoxPlace(hasChat, viewState.view, showPrompt);
  const pageStyle = usePaneHeightHold(regionRef, paneBoxRef, chatShown, pageRef);
  const composerDraft = useComposerDraft(agent);
  const killState: KillState = props.killState ?? "idle";
  const effectiveFeedState = agent.feed;
  const headerInputReason = promptComposerDisabledReason({
    feed: effectiveFeedState, leaseOwner, currentUser, leaseState,
    unavailableReason: controlsUnavailableReason ?? promptUnavailableReason, takeoverAvailable,
  });
  const keyboardDisabledReason = keyboardDisabledHint({
    feed: effectiveFeedState,
    leaseOwner,
    currentUser,
    leaseState,
    unavailableReason: controlsUnavailableReason,
    takeoverAvailable,
  });
  const activeKeyboardOutcome = visibleKeyboardOutcome(keyboardOutcome, useNoticeClock(keyboardOutcome?.at));
  const activeKeyboardNotice = keyboardOutcomeNotice(activeKeyboardOutcome);
  const stopIsDrawn = stopHasPlace(agent, effectiveFeedState, leaseState, takeoverAvailable, onStop);
  const stopIsVisible = stopIsDrawn && keyboardDisabledReason === null;
  const effectiveTerminal = {
    ...terminal,
    keyboardDisabledReason,
    keyboardRefusalReason: activeKeyboardOutcome?.kind === "refused"
      ? activeKeyboardNotice?.replace(/^keystroke refused:\s*/u, "") ?? null
      : keyboardOutcome === null
        ? terminal.keyboardRefusalReason ?? null
        : null,
  };

  const { rowNotice, sentInComposer } = useSendNoticeSlots(sends, { phone, showPrompt: boxShown });

  const answerDraft = useAnswerDraft(agent, question, answerRecord);
  const [noticeTarget, setNoticeTarget] = useState<HTMLDivElement | null>(null);
  // The phone's row and the header's line have a fixed height, so a notice that comes or goes cannot refit the terminal.
  const notices = <SurfaceNotices {...props} terminal={effectiveTerminal} sendOutcome={rowNotice} phone={phone} targetRef={setNoticeTarget} />;
  const terminalFrame = (
    <TerminalFrame
      {...effectiveTerminal}
      notices={phone ? notices : null}
      phone={phone}
      viewState={viewState}
      regionRef={attachRegion}
      paneBoxRef={paneBoxRef}
    />
  );
  const promptInput = showPrompt ? (
    <PromptInput
      draft={composerDraft}
      pageRef={pageRef}
      noticeTarget={noticeTarget}
      sentToPane={sentInComposer}
      outcomeShown={rowNotice !== null}
      onDraftEdit={() => claimComposerDraft(agent)}
      occupant={agent}
      questionWaiting={question !== null}
      machineTakesNoImages={machineTakesNoImages(props.machineFeed)}
      key={`${composerPaneKey(agent)}\u0000${String(composerDraft.id)}`}
      {...composerModeProps(question, agent.agentKind, promptSuccessNotice, attachmentsAvailable)}
      agentWorking={effectiveFeedState === "live" && agent.sessionId !== null && agent.assignment === "working" && agent.background !== true && question === null}
      machineOs={props.machineFeed.os}
      customCommands={agentSlashCommands(agent, props.machineFeed)}
      feedState={effectiveFeedState}
      leaseOwner={leaseOwner}
      leaseState={leaseState}
      currentUser={currentUser}
      takeoverAvailable={takeoverAvailable}
      onSubmit={composerSubmitFor(question, onAnswer, onSendPrompt)}
      sendRoute={composerRouteFor(question)}
      unavailableReason={question?.needsOpen === true ? "Open the queued question first" : promptUnavailableReason}
      keyboardOutcome={activeKeyboardOutcome}
      stopIsPending={keyboardPendingCount > 0}
      stopIsVisible={stopIsVisible}
      stopIsDrawn={stopIsDrawn}
      onStop={onStop}
      sendStore={props.sendStore}
      onClearLine={props.onClearLine}
      terminalRegion={terminalRegion}
      onCancelWaiting={props.onCancelWaiting}
      phone={phone}
      boxHidden={boxHidden}
      onShowBox={() => viewState.setView("chat")}
    />
  ) : promptSlot ?? null;
  const hasEffortControls = onSendEffortKey !== undefined && effortControlsSupported(agent);
  const canChangeEffort = keyboardDisabledReason === null
    && leaseState?.kind === "yours"
    && leaseState.resumePending !== true
    && question === null
    && effortInputIsSafe(agent);

  const identity: SurfaceTopBarProps = {
    agent,
    machineNames: props.machineNames,
    nameHeading: props.nameHeading,
    currentUser,
    leaseOwner,
    leaseState,
    killState,
    onKillRequest,
    killAvailable,
    killBusy: killStatus?.busy === true,
    takeoverAvailable,
    controlsHeld: props.controlsHeld,
  };
  const answer: AnswerFormInput | null = question === null ? null : {
    question,
    feedState: effectiveFeedState,
    leaseOwner,
    leaseState,
    currentUser,
    takeoverAvailable,
    answerRecord,
    onSubmit: onAnswer,
  };
  const classes = phone ? PHONE_SURFACE_CLASSES : WIDE_SURFACE_CLASSES;
  // Every range draws one tree with the same parts, so crossing a range boundary remounts neither
  // the terminal nor the composer. On the phone the wrappers are display:contents and each slot
  // takes its own grid row.
  return (
    <CancelWaitingContext value={offeredIf(props.onCancelWaiting, cancelWaitingRef)}>
    <div className={classes.outer} ref={pageRef} style={pageStyle} data-agent-surface-layout={phone ? "phone" : "wide"} data-agent-surface-compact={range !== "desktop"} data-agent-kind={agent.agentKind}>
      <div className={classes.grid}>
        <div className={classes.head}>
          <SurfaceHeadSlots
            backCount={backCount}
            chat={terminal.chat ?? null}
            classes={classes}
            effortControls={<>
              {hasEffortControls ? (
                <AgentEffortControls
                  key={JSON.stringify([agent.machine, agent.sessionId, agent.occurrenceId])}
                  disabled={!canChangeEffort}
                  send={onSendEffortKey}
                  noticeTarget={noticeTarget}
                />
              ) : null}
              <HeaderCommands
                agent={agent}
                actions={onCommand}
                compact={compact}
                modelSwitch={modelSwitch}
                asking={question !== null}
                // The message box's own reading: sending takes control, so nobody need hold the agent first.
                inputReason={headerInputReason}
                canSend={question === null && headerInputReason === null}
                noticeTarget={noticeTarget}
                sendHeld={props.sendHeld === true}
                stop={headerStop(boxHidden, stopIsVisible, keyboardPendingCount, onStop)}
              />
            </>}
            agent={props.agent ?? undefined}
            identity={identity}
            notices={phone ? null : notices}
            noticeTarget={noticeTarget}
            onBack={phone ? onBack : undefined}
            phone={phone}
            viewState={viewState}
          />
          {answer === null ? null : (
            <SurfaceAnswer answer={answer} draft={answerDraft} className={classes.question} phone={phone} noticeTarget={noticeTarget} />
          )}
        </div>
        <div className={classes.columns} data-agent-surface-columns>
          <div className={classes.mainColumn} data-agent-main-column>
            <div className={classes.frameSlot} data-agent-frame-slot="">{terminalFrame}</div>
            <div className={classes.composerSlot} data-composer-slot="">{promptInput}</div>
          </div>
        </div>
        <KeyBarSlot keyRow={viewState.view === "terminal" ? terminal.keyRow : null} phone={phone} />
      </div>
      {props.killState === "confirming" ? (
        <KillConfirm agent={agent} feedState={agent.feed} killState={props.killState} evidence={props.killEvidence}
          onCancel={props.onKillCancel} onConfirm={props.onKillConfirm}
          fallbackFocus={() => pageRef.current?.querySelector<HTMLElement>("[data-agent-controls]")} />
      ) : null}
    </div>
    </CancelWaitingContext>
  );
}

/** The phone key row stays in sight as the terminal page scrolls. */
function KeyBarSlot({ keyRow, phone }: Readonly<{ keyRow: ReactNode; phone: boolean }>): React.JSX.Element | null {
  if (keyRow === null || keyRow === undefined) {
    return null;
  }
  return <div className={phone ? `sticky bottom-0 z-30 row-start-7 ${GIVES_WAY}` : "row-start-3"}>{keyRow}</div>;
}

interface SurfaceClasses {
  readonly outer: string;
  readonly grid: string;
  readonly head: string;
  readonly topBar: string;
  readonly question: string;
  readonly columns: string;
  readonly mainColumn: string;
  readonly frameSlot: string;
  readonly composerSlot: string;
}

// While an answer is typed on a phone, these leave their room to the question. They stay where the operator
// last went to the composer or the terminal. Each class is written out whole, for Tailwind to find it.
const GIVES_WAY = "in-[[data-agent-surface-layout=phone]:not([data-keys-kept]):has([data-soft-keyboard=open]):has([data-question-box])]:hidden";
const EMPTY_GIVES_WAY = "not-has-[>:not(:empty)]:in-[[data-agent-surface-layout=phone]:not([data-keys-kept]):has([data-soft-keyboard=open]):has([data-question-box])]:hidden";
const GROUP_WRAP = "has-[[data-switch-note]]:flex-wrap has-[[data-switch-note]]:overflow-visible has-[[data-switch-note]]:whitespace-normal [&>[data-switch-note]]:flex [&>[data-switch-note]]:w-full [&>[data-switch-note]]:min-w-0 [&>[data-switch-note]]:shrink [&>[data-switch-note]]:flex-wrap [&>[data-switch-note]]:items-center [&>[data-switch-note]]:gap-1 [&>[data-switch-note]]:overflow-visible [&>[data-switch-note]]:whitespace-normal";
const PHONE_NOTICES = `h-7 overflow-x-auto overscroll-x-contain px-3 [scrollbar-width:thin] pointer-coarse:h-[44px] [&>*]:shrink-0 has-[[data-switch-note]]:h-auto has-[[data-switch-note]]:overflow-x-visible has-[[data-switch-note]]:py-1 pointer-coarse:has-[[data-switch-note]]:min-h-[44px] ${GROUP_WRAP}`;
// The rest of the header's line, with room for "Send failed" kept free: a long notice is cut, and its tooltip has the full text.
// The result of an action of the operator (data-outcome) comes first and is cut last, then Retry, then the rest.
const WIDE_NOTICES = `min-w-[4.5rem] flex-1 basis-0 overflow-hidden px-1 [&>*]:min-h-0! [&>*]:min-w-0 [&>*]:shrink-[999] [&>*]:truncate has-[[data-switch-note]]:basis-full ${GROUP_WRAP}`
  + " [&>[data-outcome]]:order-first [&>[data-outcome]]:max-w-full [&>[data-outcome]]:shrink-0!"
  + " [&>[data-api-error-retry]]:order-[-1] [&>[data-api-error-retry]]:shrink!"
  + " [&>[data-terminal-not-connected]]:min-w-14! [&>[data-terminal-not-connected]]:shrink!";

const WIDE_SURFACE_CLASSES: SurfaceClasses = {
  outer: "h-full min-h-0 overflow-hidden bg-bg px-6 pt-4 pb-6 text-ink has-[[data-terminal-key-row]]:pb-0",
  grid: "grid h-full min-h-0 w-full grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] gap-4 in-data-[agent-surface-compact=true]:gap-1",
  head: "grid grid-cols-[minmax(0,1fr)] gap-4",
  topBar: "",
  // Placed by order, not row, so an absent question box leaves no empty row and no extra gap.
  question: "order-1",
  columns: "relative grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)]",
  mainColumn: "grid min-h-0 min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto] gap-2",
  frameSlot: "contents",
  composerSlot: "contents",
};

const PHONE_SURFACE_CLASSES: SurfaceClasses = {
  outer: "h-full min-h-0 overflow-y-auto bg-bg text-ink [&_.rename-field__input]:min-h-11 pointer-coarse:[&_.rename-field__input]:min-h-[44px]",
  grid: "grid h-full grid-cols-[minmax(0,1fr)] grid-rows-[auto_auto_auto_minmax(6rem,1fr)_auto_auto_auto]",
  head: "contents",
  topBar: "row-start-1",
  question: "row-start-5 pt-3 pb-2",
  columns: "contents",
  mainColumn: "contents",
  frameSlot: "row-start-4 grid min-h-0 pt-2",
  composerSlot: `row-start-6 ${GIVES_WAY}`,
};

/** Beside effort, for an idle Claude agent the message box could send to. */
export function HeaderCommands({ agent, actions, compact, modelSwitch, canSend, asking, inputReason = null, noticeTarget, sendHeld = false, stop }: {
  agent: AgentSurfaceProps["agent"];
  actions: CommandActions | undefined;
  compact?: CompactControl | undefined;
  modelSwitch?: AgentSurfaceProps["modelSwitch"];
  canSend: boolean;
  asking: boolean;
  inputReason?: string | null;
  noticeTarget: HTMLElement | null;
  sendHeld?: boolean;
  /** Stop for a view that has no message box to hold it. */
  stop?: Readonly<{ visible: boolean; pending: boolean; press: (() => boolean) | undefined }> | undefined;
}): React.JSX.Element | null {
  const reason = commandDisabledReason(agent, canSend, asking, inputReason);
  const buttonsOff = commandDisabledReason(agent, canSend, false, inputReason);
  const buttonsReason = buttonsOff === undefined ? undefined : reason;
  const session = JSON.stringify([agent.machine, agent.sessionId, agent.occurrenceId]);
  return (
    <>
      {stop === undefined ? null : (
        <Button aria-label="stop agent" className={`shrink-0 in-data-[agent-surface-layout=phone]:w-[44px] in-data-[agent-surface-layout=phone]:in-data-[agent-header-collapsed]:px-0 ${stop.visible ? "" : "invisible transition-none"}`} data-touch-exempt="agent-header"
          data-walk="agent-stop" disabled={!stop.visible || stop.pending} onClick={stop.press} type="button" variant="outline">
          <Square aria-hidden className="hidden fill-current in-data-[agent-surface-layout=phone]:block" />
          <span className="in-data-[agent-surface-layout=phone]:hidden">Stop</span>
        </Button>
      )}
      <AgentModelControl key={`model ${session}`} offer={modelSwitch} sendHeld={sendHeld}
        reason={reason} model={agent.model} modelSource={agent.modelSource} agent={agent} noticeTarget={noticeTarget} />
      {showsCodexSpeed(agent) ? (
          <CodexSpeedControl agent={agent} disabled={reason !== undefined} held={sendHeld} />
        ) : null}
      {agent.agentKind !== "claude" ? null : (
        <AgentCommandControls
          key={session}
          actions={actions}
          compact={compact}
          press={agent.compactPress}
          reason={buttonsReason}
          asking={asking || agent.questionId !== null}
          noticeTarget={noticeTarget}
        />
      )}
    </>
  );
}

function CodexSpeedControl({ agent, disabled, held }: { agent: AgentRow; disabled: boolean; held: boolean }): React.JSX.Element {
  const restart = useAgentRestart(restartSubjectOf(agent));
  const [heldNotice, setHeldNotice] = useState(false);
  const fast = agent.codexSpeed === "priority";
  const open = isOpenSwitch(agent.agentSwitch);
  const speedKnown = agent.codexSpeed !== undefined && agent.away !== true && agent.sessionId !== null;
  const saved = agent.agentSwitch?.codexSpeed === undefined ? undefined : switchReading(agent.agentSwitch, { running: agent.away !== true });
  const notice = held && heldNotice ? NOT_CONNECTED_NOTICE : saved?.line ?? (restart.record?.codexSpeed === undefined ? null : restart.notice);
  return (
    <div className="flex flex-col items-start gap-1">
      <Button aria-pressed={speedKnown ? fast : undefined} disabled={disabled || restart.busy || open || !speedKnown}
        onClick={() => held ? setHeldNotice(true) : restart.submitSpeed(fast ? "default" : "priority")} type="button" variant="outline">
        {speedKnown ? `Fast mode ${fast ? "on" : "off"}` : "Fast mode"}
      </Button>
      <span className="text-xs text-muted-foreground">Restarts in this conversation</span>
      {restartCosts(agent).map(cost => <span className="text-xs text-muted-foreground" key={cost}>{cost}</span>)}
      {notice === null ? null : <span role="status">{notice}</span>}
    </div>
  );
}

function SurfaceHeadSlots({
  agent,
  backCount,
  chat,
  classes,
  effortControls,
  identity,
  notices,
  noticeTarget,
  onBack,
  phone,
  viewState,
}: {
  agent: AgentRow | undefined;
  backCount: number | undefined;
  chat: TerminalChat | null;
  classes: SurfaceClasses;
  effortControls: ReactNode;
  identity: SurfaceTopBarProps;
  notices: ReactNode;
  noticeTarget: HTMLElement | null;
  onBack: (() => void) | undefined;
  phone: boolean;
  viewState: AgentViewState;
}): React.JSX.Element {
  return (
    <div className={classes.topBar}>
      <SurfaceTopBar
        {...identity}
        onBack={onBack}
        backCount={backCount}
        wide={!phone}
        notices={notices}
        commands={
          <>
            {chat === null ? null : (
              <AgentViewRow
                agent={agent}
                noticeTarget={noticeTarget}
                chatTabLabel={chat.tabLabel}
                onSelect={viewState.setView}
                onToolCallsChange={viewState.setToolCalls}
                switcherId={viewState.switcherId}
                toolCalls={viewState.toolCalls}
                view={viewState.view}
              />
            )}
            {effortControls}
          </>
        }
      />
    </div>
  );
}

/** Keeps the text typed for a question until another question comes or an answer to it is taken. */
function useAnswerDraft(agent: AgentSurfaceProps["agent"], question: AgentSurfaceProps["question"], record: AnswerRecord | undefined) {
  const held = useRef({ key: "", text: "" });
  const key = question == null ? null : JSON.stringify([agent.machine, agent.sessionId, question.id]);
  const taken = question != null && record?.questionId === question.id && record.status === "accepted";
  if (key !== null && (key !== held.current.key || taken)) {
    held.current = { key, text: "" };
  }
  return held;
}

/** The answer box in its row, with the sign that the question starts out of sight where the person answers. */
function SurfaceAnswer({ answer, draft, className, phone, noticeTarget }: { answer: AnswerFormInput; draft: RefObject<{ text: string }>; className: string; phone: boolean; noticeTarget: HTMLElement | null }): React.JSX.Element {
  return (
    <div className={`relative ${className}`} data-question-id={answer.question.id}>
      {phone ? <span className="pointer-events-none absolute start-8 bottom-8 z-10 hidden border border-border-strong bg-surface px-1 text-step--1 text-ink-2 in-data-more-above:block">More above</span> : null}
      <SurfaceQuestion answer={answer} draft={draft} key={answer.question.id} wide={!phone} noticeTarget={noticeTarget} />
    </div>
  );
}

/** The answer's text and send state live here, above the range's classes, so unfolding keeps them. */
function SurfaceQuestion({ answer, draft, wide, noticeTarget }: { answer: AnswerFormInput; draft: RefObject<{ text: string }>; wide: boolean; noticeTarget: HTMLElement | null }): React.JSX.Element {
  const form = useAnswerForm({ ...answer, initialAnswer: draft.current.text });
  useLayoutEffect(() => {
    draft.current.text = form.answer;
  }, [draft, form.answer]);
  // The box takes rows from the terminal, and a pane refit to fewer rows can push the question off
  // the agent screen, which closes the box. The fit waits until the box closes. CAI-3785.
  useLayoutEffect(() => beginLayoutMove("question"), []);
  return <QuestionBox form={form} question={answer.question} wide={wide} noticeTarget={noticeTarget} />;
}
