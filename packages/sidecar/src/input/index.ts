/**
 * Lease-fenced session input uses raw text for `session.input` and raw terminal bytes for
 * `session.keys`. Delivery confirmation counts non-overlapping occurrences of normalized delivery
 * text across an initial pre-send pane read and subsequent reads from the same source. A redraw or
 * scroll, including a changed header, normally lowers or preserves the count. A tail window that
 * shrinks by a line can expose an older copy. That residual is a known limit: the observer cannot
 * distinguish this delivery from history already inside the window. A repeated delivery with an
 * earlier visible copy is unconfirmed until a new occurrence appears.
 *
 * False negatives are intentional. A delivery longer than the observation window, masked echo such
 * as a password prompt, a TUI that consumes input without echo, and an alternate-screen application
 * Each report is delivery-unconfirmed by design. Slash prompts use daemon acknowledgment as
 * delivery evidence because the agent can replace command text before it appears in pane
 * output. For tasks 2.13 and 2.10, delivery-unconfirmed does not mean delivery failed.
 * CSI sequences, OSC strings, and single-character escapes
 * are stripped, and whitespace is collapsed so terminal styling and wrapping do not affect the result.
 */
import { MODEL_SWITCH_NOTICES } from "@cairn/contract";
import {
  inputLineRows,
  checkEncodedPromptAttachments,
  errorSchema,
  inputAcceptedSchema,
  isSlashPrompt,
  WRITES_LANDED_PHRASE,
  formatPromptSenderLine, prependPromptSenderLine,
  PROMPT_SENDER_ID_PATTERN,
  promptAttachmentProblemText,
  type EncodedPromptAttachment,
  keysAcceptedSchema,
  type AgentStateMessage,
  type PromptSender,
  type ToolsReconnectNotice,
  promptAcceptedSchema,
  promptDeliveredSchema,
  promptPendingSchema,
  type ErrorMessage,
  type InputAcceptedMessage,
  type KeysAcceptedMessage,
  type OccurrenceKeysMessage,
  type PromptAcceptedMessage,
  type PromptDeliveredMessage,
  type PromptPendingMessage,
  type ServerMessage,
  type SessionKeysMessage,
  type SessionInputMessage,
  type SessionPromptMessage,
  isSetupCheckAgentName,
  supportedAgentKindFor,
  type SupportedAgentKind,
  type InputLineRows,
  type CancelOutcome,
} from "@cairn/contract";
import { codexPasteMarker, codexRuledBox, codexRuledDraftRows } from "../codex-composer.ts";
import type { DaemonAdmissionVerdict } from "../daemon/admission.ts";
import { readAgentInputLine, readComposer, readStrictInputLine } from "@cairn/connector";
import { claudeFooterIndex } from "../claude-footer.ts";
import type { DeliveryClaim, DeliveryRecord, SentImageRow, SentImageStore } from "../sent-images.ts";
import { NO_COMPOSER_TEXT, PANE_UNREAD_TEXT, PromptAttachmentRefusal, SLASH_ATTACHMENT_TEXT } from "./prompt-attachment-refusal.ts";
import {
  LeaseRegistry,
  occurrenceLeaseKey,
  type LeaseKey,
  type LeaseTransitionEvent,
} from "../lease/index.ts";

const ANSI_ESCAPE_CHARACTER = String.fromCharCode(27);
const ANSI_BELL_CHARACTER = String.fromCharCode(7);
const ANSI_ESCAPE_SEQUENCE_PATTERN = new RegExp(
  `${ANSI_ESCAPE_CHARACTER}(?:\\[[0-?]*[ -/]*[@-~]|\\][\\s\\S]*?(?:${ANSI_BELL_CHARACTER}|${ANSI_ESCAPE_CHARACTER}\\\\)|[@-_])`,
  "gu",
);
const C1_CSI_SEQUENCE_PATTERN = new RegExp(
  `${String.fromCharCode(155)}[0-?]*[ -/]*[@-~]`,
  "gu",
);
const TERMINAL_ESCAPE_SEQUENCE_PATTERN = new RegExp(
  `^${ANSI_ESCAPE_CHARACTER}(?:O.|\\[[0-?]*[ -/]*[@-~])`,
  "u",
);
const TERMINAL_FUNCTION_KEY_PATTERN = new RegExp(
  `^${ANSI_ESCAPE_CHARACTER}(?:O([P-S])|\\[(?:1;([2-8]))?([P-S])|\\[(\\d+)(?:;([2-8]))?~)$`,
  "u",
);
const TERMINAL_ARROW_KEY_PATTERN = new RegExp(
  `^${ANSI_ESCAPE_CHARACTER}(?:O|\\[(?:1;([2-8]))?)([A-D])$`,
  "u",
);
const BRACKETED_PASTE_START = `${ANSI_ESCAPE_CHARACTER}[200~`;
const BRACKETED_PASTE_END = `${ANSI_ESCAPE_CHARACTER}[201~`;
export const MAX_SESSION_KEYS_BYTES = 64 * 1024;
const OCCURRENCE_PROMPT_CONFIRMATION_INTERVAL_MS = 1_000;
const INPUT_UNCONFIRMED_TEXT = "Agent input is being checked";
const OCCURRENCE_PROMPT_CONFIRMATION_WINDOW_MS = 8_000;
// Codex on Windows drew 3,500 characters in 6.7 s and 9,000 in 13.8 s.
const OCCURRENCE_KICKOFF_CONFIRMATION_WINDOW_MS = 20_000;
export const MAX_IN_FLIGHT_FRAMES_PER_SESSION = 64;

export interface SessionLocator {
  locate(nodeId: string, sessionId: string): { paneId: string; occurrenceId?: string; agentId?: string } | undefined;
}

export interface OccurrenceLocator {
  locateOccurrence(
    nodeId: string,
    occurrenceId: string,
  ): {
    paneId: string;
    agentId: string;
    sessionId: string | null;
    agentStatus?: string;
    name?: string | undefined;
    agentKind?: string | undefined;
  } | undefined;
  occurrenceAfterReconnect?(nodeId: string, occurrenceId: string): string | undefined;
}

type OccurrenceTarget = Readonly<{ nodeId: string; occurrenceId?: string | undefined }>;
type LocatedOccurrence = NonNullable<ReturnType<OccurrenceLocator["locateOccurrence"]>>;

function canConfirmOccurrencePrompt(
  occurrence: LocatedOccurrence | undefined,
  message: OccurrenceKeysMessage,
  paneId: string,
): boolean {
  return occurrence !== undefined
    && occurrence.agentId === message.agentId
    && occurrence.paneId === paneId
    && occurrence.sessionId === null
    && (occurrence.agentStatus === "idle" || occurrence.agentStatus === "done");
}

/** Set from the connection the sidecar authenticated; absent means automation. */
export type InputOrigin = "operator" | "automation" | Readonly<{ firstClaudeTerminalId: string }>;

export type InputAdmission = Readonly<{
  nodeId: string;
  sessionId: string;
  paneId: string;
  /** The occurrence the write named; its pane is the target even when another pane shares the session. */
  occurrenceId?: string;
  ownerId: string;
  epoch: number;
  origin?: InputOrigin;
  sender?: PromptSender | undefined;
}>;

export type InputAdmissionVerdict =
  | DaemonAdmissionVerdict
  | { readonly kind: "session-changed" }
  | { readonly kind: "operator-session-required" }
  | { readonly kind: "input-unconfirmed" }
  | { readonly kind: "unauthorized" };

export const STOP_REFUSAL_NOTICES: ReadonlyMap<string, string> = new Map([
  ["stop-approval-open", "An approval is open"],
  ["stop-question-open", "A question is open"],
  ["stop-menu-open", "A menu is open"],
]);

export type CancelReceipt = Readonly<{ cancel: CancelOutcome; inputLine: InputLineRows }>;

export type InputAdmissionValidator = Readonly<{
  guardedStop?: true;
  /** The rows the operator was shown; marks the pane.keys write as his Clear line. */
  clearLineRows?: readonly string[];
  /** The waiting sends the operator canceled; marks the pane.keys write as their Cancel. */
  cancelSendIds?: readonly string[];
  admit(): InputAdmissionVerdict;
  beforeDispatch?(): void;
  expectedTerminalId?: string;
  dispatchSignal?: AbortSignal;
  onLateNotTyped?: () => void;
  inputAdmission: InputAdmission;
  onWriteSent?: (() => void) | undefined;
}>;

export interface DaemonInputPort {
  clearLineOffered?(nodeId: string): boolean;
  sendText(
    nodeId: string,
    paneId: string,
    text: string,
    admission: InputAdmissionValidator,
  ): Promise<void>;
  sendKeys(
    nodeId: string,
    paneId: string,
    keys: readonly string[],
    admission: InputAdmissionValidator,
  ): Promise<void | string | InputLineRows | CancelReceipt>;
  /**
   * With attachments, resolves only once the machine reports a path for every image. composerGuard
   * asks the machine to type into a Claude pane only over a ready composer with no menu on screen.
   * A rejection carrying `nothingTyped: true` proves the prompt never reached the pane.
   */
  submitPrompt(
    nodeId: string,
    paneId: string,
    prompt: string,
    admission: InputAdmissionValidator,
    onLateAccepted?: () => void,
    attachments?: readonly EncodedPromptAttachment[],
    options?: Readonly<{ composerGuard?: boolean; requestId?: string; requireImageSubmission?: boolean; requireSubmissionProof?: boolean;
      delivery?: SessionPromptMessage["delivery"]; requireIdleEmpty?: IdleEmptyPrompt;
      requireFailedTurn?: FailedTurn; respectDraft?: boolean; requireIdleComposer?: true }>,
  ): Promise<void>;
}

export interface PaneObserver {
  readRecent(nodeId: string, paneId: string, lines: number): Promise<string>;
}

/**
 * The feed's view of one agent: the listener hears whether each record shows it working, starting
 * with the record the feed holds now. It is how a prompt is seen started when its text never shows
 * in the pane. watchAgent follows the terminal, because a starting agent has no session to follow.
 */
export type SessionActivityOccurrence = Readonly<{
  occurrenceId: string;
  onDeparted: () => void;
}>;

export interface SessionActivitySource {
  /** With an occurrence, only its records count and its departure is reported: two panes can share a session. */
  watchSession(
    nodeId: string,
    sessionId: string,
    listener: (working: boolean, waiting?: boolean) => void,
    occurrence?: SessionActivityOccurrence,
  ): () => void;
  watchAgent(nodeId: string, agentId: string, listener: (working: boolean) => void): () => void;
}

/** Schedules the callback after delayMs and returns a function that cancels it. */
export type InputTimer = (callback: () => void, delayMs: number) => () => void;

/**
 * Runs first inside a frame's queued turn: moves the agent to the sender when its input takes
 * control, and names the epoch to deliver at, or refuses the frame with the returned reply.
 */
export type TakeoverStep = () => Readonly<{ epoch: number }> | ServerMessage;

type TakeoverOutcome<Message> = Readonly<{ deliver: Message }> | Readonly<{ refused: ServerMessage }>;

function takenOver<Message extends { readonly epoch: number }>(
  message: Message,
  takeover: TakeoverStep | undefined,
): TakeoverOutcome<Message> {
  if (takeover === undefined) {
    return { deliver: message };
  }
  const step = takeover();
  return "type" in step ? { refused: step } : { deliver: { ...message, epoch: step.epoch } };
}

export const realInputTimer: InputTimer = (callback, delayMs) => {
  const handle = setTimeout(callback, delayMs);
  return () => clearTimeout(handle);
};

/** How long a refused message waits before the agent's input line is read again. */
export const OCCUPIED_LINE_RETRY_MS = 5_000;

function abortOf(signal: AbortSignal): Pick<PromptStartWatch, "onSettled"> {
  return { onSettled: (wake) => {
    signal.addEventListener("abort", wake, { once: true });
    return () => signal.removeEventListener("abort", wake);
  } };
}

export type PromptStartedBy = PromptAcceptedMessage["startedBy"];

class PromptHeldInComposerError extends Error {}
class PromptLeftComposerError extends Error {}

/**
 * Hears the session's working state around one prompt. Only a change into working that follows a
 * non-working record and comes after the write began counts: an agent already busy, or one that
 * went busy before the write, has not been seen acting on this prompt.
 */
class PromptStartWatch {
  #writeIssued = false;
  #lastWorking: boolean | undefined;
  #started = false;
  #cancelNote: string | undefined;
  readonly #wakers = new Set<() => void>();

  public readonly observe = (working: boolean): void => {
    if (this.#cancelNote !== undefined) {
      return;
    }
    if (working && this.#lastWorking === false && this.#writeIssued) {
      this.#started = true;
      this.#wake();
    }
    this.#lastWorking = working;
  };

  public get started(): boolean {
    return this.#started;
  }

  /** Why the watch stopped listening before a start; a cancelled watch never becomes started. */
  public get cancelNote(): string | undefined {
    return this.#cancelNote;
  }

  public get settled(): boolean {
    return this.#started || this.#cancelNote !== undefined;
  }

  public markWriteIssued(): void {
    this.#writeIssued = true;
  }

  public cancel(note: string): void {
    if (this.settled) {
      return;
    }
    this.#cancelNote = note;
    this.#wake();
  }

  public onSettled(wake: () => void): () => void {
    this.#wakers.add(wake);
    return () => this.#wakers.delete(wake);
  }

  #wake(): void {
    for (const wake of [...this.#wakers]) {
      wake();
    }
  }
}

type IdleEmptyPrompt = Readonly<{
  claudeSessionId: string; onMark?: (transcriptMark: number) => void;
  sessionCommand?: true; handoffAsk?: true; compact?: Readonly<{ confirmed?: Readonly<{ pressId: string; from: number }> }>;
}>;

/** A send typed only under the strict guard. */
const isStrict = (idleEmpty: IdleEmptyPrompt | undefined): boolean => idleEmpty?.sessionCommand === true || idleEmpty?.handoffAsk === true;

type FailedTurn = Readonly<{ sessionId: string; turnId: string }>;

type SessionPromptContext = Readonly<{
  reconnectDeadline: number;
  sequence: number | undefined;
  onLatePromptSettled: ((message: PromptPendingMessage) => void) | undefined;
  onPromptDelivered: ((message: PromptDeliveredMessage) => void) | undefined;
  signal: AbortSignal | undefined;
  current?: (() => boolean) | undefined;
  onPromptWriteIssued?: (() => void) | undefined;
  onPromptNotTyped?: ((composerBusy: boolean, refusal?: string) => void) | undefined;
  receiptOnly?: boolean;
  kickoff?: boolean;
  canDispatch?: () => boolean;
  beforeDispatch?: () => void;
  /** Set for another agent's message: its sender line comes first, or nothing is typed. */
  senderLine?: Readonly<{ answerNeeded: boolean }>;
  /** Asks the machine to prove the submission where no delivery way does. */
  submissionProof?: true;
  expectedTerminalId?: string;
  onWriteSent?: (() => void) | undefined;
  sender?: PromptSender | undefined;
  /** An approved slash command from another agent: typed only over an idle, empty composer, and no turn follows. */
  idleEmpty?: IdleEmptyPrompt | undefined;
  requireIdleComposer?: true;
  /** A sidecar-written notice is typed whatever the input line holds. */
  notice?: boolean | undefined;
  respectDraft?: boolean | undefined;
  atRest?: boolean | undefined;
  onLineOccupied?: (() => void) | undefined;
  onInputUnconfirmed?: (() => void) | undefined;
  /** A retry's check: the machine types only if this failed turn is still the last one. */
  failedTurn?: FailedTurn | undefined;
}>;

type OccurrencePromptContext = Readonly<{
  sequence: number | undefined;
  onPromptDelivered: ((message: KeysAcceptedMessage) => void) | undefined;
  onLatePromptSettled: ((message: PromptPendingMessage) => void) | undefined;
  signal: AbortSignal | undefined;
  current?: (() => boolean) | undefined;
  onPromptWriteIssued?: (() => void) | undefined;
  /** A lane's first brief, which its box may take far longer to draw than a reply. */
  kickoff?: boolean | undefined;
  sender?: PromptSender | undefined;
}>;

type PromptWatchTracking = Readonly<{
  leaseKey: LeaseKey;
  ownerId: string;
  paneId: string;
  signal: AbortSignal | undefined;
  stopFeed: (() => void) | undefined;
}>;

/**
 * leaseKey is the one field that changes: a same-owner transfer moves the prompt onto the new key.
 * sequence orders prompts across both routes, so a confirmation only ever supersedes older ones.
 */
/** What a confirmed write needs to supersede the prompts issued before it; a tracked watch is one. */
type ConfirmedPromptWrite = Readonly<{ sequence: number; paneId: string; leaseKey: LeaseKey }>;

type TrackedPromptWatch = Omit<PromptWatchTracking, "leaseKey"> & {
  leaseKey: LeaseKey;
  readonly watch: PromptStartWatch;
  readonly sequence: number;
  readonly onAbort: () => void;
};

type PromptStartOutcome =
  | Readonly<{ kind: "started"; startedBy: PromptStartedBy }>
  | Readonly<{ kind: "pending"; note?: string | undefined }>;

type DeliveredPrompt = Readonly<{ at: number; promptInComposer?: boolean | undefined }>;

type PromptTextObservation = {
  readonly nodeId: string;
  readonly paneId: string;
  readonly normalizedPrompt: string;
  readonly baselineCount: number;
  readonly requireSubmitted?: boolean;
  active: boolean;
  /** Set as the text is seen, so a check still running presses no Enter. */
  seen?: true;
  note?: string;
  pendingRead: PendingPaneRead | undefined;
};

function sameLeaseKey(left: LeaseKey, right: LeaseKey): boolean {
  return left.nodeId === right.nodeId && left.sessionId === right.sessionId;
}

/**
 * What a lease event does to a watch on its current key: a release or another owner ends it, and
 * a same-owner transfer away from its key moves it to the destination so later events still find it.
 */
function leaseEventEffect(
  event: LeaseTransitionEvent,
  tracking: Readonly<{ leaseKey: LeaseKey; ownerId: string }>,
): "cancel" | "follow" | "none" {
  if (event.kind !== "transferred") {
    if (!sameLeaseKey(event.key, tracking.leaseKey)) {
      return "none";
    }
    return event.kind === "released" || event.ownerId !== tracking.ownerId ? "cancel" : "none";
  }
  const fromTracked = sameLeaseKey(event.fromKey, tracking.leaseKey);
  if (!fromTracked && !sameLeaseKey(event.toKey, tracking.leaseKey)) {
    return "none";
  }
  if (event.ownerId !== tracking.ownerId) {
    return "cancel";
  }
  return fromTracked ? "follow" : "none";
}

function promptTextObservation(
  message: Pick<SessionPromptMessage, "nodeId" | "prompt">,
  paneId: string,
  baselineCount: number | undefined,
): PromptTextObservation | undefined {
  const normalizedPrompt = normalizePaneText(message.prompt);
  return baselineCount === undefined || normalizedPrompt.length === 0
    ? undefined
    : { nodeId: message.nodeId, paneId, normalizedPrompt, baselineCount, active: true, pendingRead: undefined };
}

function watchOutcome(watch: PromptStartWatch): PromptStartOutcome | undefined {
  if (watch.started) {
    return { kind: "started", startedBy: "working" };
  }
  return watch.cancelNote === undefined ? undefined : { kind: "pending", note: watch.cancelNote };
}

function pendingOutcome(text: PromptTextObservation | undefined): PromptStartOutcome {
  return text?.note === undefined ? { kind: "pending" } : { kind: "pending", note: text.note };
}

export type PromptSenderRecorder = Readonly<{
  mintDeliveryId(): string;
  recordDelivery(record: DeliveryRecord): DeliveryClaim;
  /** What the claimed delivery's sender line tells its agent about an agent's command. */
  toolsNotice?(deliveryId: string): ToolsReconnectNotice | undefined;
  recordImages(deliveryId: string, images: readonly SentImageRow[]): boolean;
  deleteDelivery(deliveryId: string): void;
}>;

type ClaimedDelivery = Readonly<{ deliveryId: string; sender: PromptSender; notice?: ToolsReconnectNotice | undefined }>;

const isWebOperator = (origin: InputOrigin | undefined, sender: PromptSender): boolean =>
  origin === "operator" && sender.kind === "operator" && sender.via === "web";

export interface SessionInputHandlerOptions {
  readonly questionNeedsOpen?: (nodeId: string, sessionId: string, agentId?: string) => boolean;
  readonly onFollowUpWritten?: (nodeId: string, occurrenceId: string, startedAfterWrite?: boolean) => void;
  readonly promptSender?: PromptSenderRecorder | undefined;
  readonly sentImages?: Pick<SentImageStore, "save" | "settle" | "discard"> | undefined;
  readonly leases: LeaseRegistry;
  readonly locator: SessionLocator;
  readonly isConnectedFor?: (nodeId: string) => boolean;
  readonly isReadyForPrompt?: (nodeId: string) => boolean;
  readonly onReconnect?: (nodeId: string, listener: () => void) => () => void;
  readonly occurrenceLocator?: OccurrenceLocator;
  readonly port: DaemonInputPort;
  /**
   * The input state the feed last published for a session's agent. Automation input is refused
   * while it is unknown or not known at all; absent means this handler has no feed to ask.
   */
  readonly inputStateFor?: (nodeId: string, sessionId: string) => AgentStateMessage["state"] | undefined;
  /** The same, for an agent addressed by its occurrence before it has a session. */
  readonly inputStateForAgent?: (nodeId: string, agentId: string) => AgentStateMessage["state"] | undefined;
  readonly inputUnconfirmedForAgent?: (nodeId: string, agentId: string) => boolean;
  readonly observer: PaneObserver;
  /**
   * The visible screen with its colours, read before a write that is not the operator's, and for the text in the
   * input line when a menu refuses one that is; absent means neither look.
   */
  readonly readScreen?: (nodeId: string, paneId: string) => Promise<string>;
  readonly occupiedLineReason?: (screen: string, agentKind: SupportedAgentKind | undefined, working?: boolean, atRest?: boolean) => string | undefined;
  readonly deliveryTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly observationLines: number;
  readonly now?: () => number;
  /** Absent means a prompt can be seen started only by its text in the pane. */
  readonly activity?: SessionActivitySource;
  readonly timer?: InputTimer;
}

type PaneReadOutcome =
  | { readonly kind: "fulfilled"; readonly text: string }
  | { readonly kind: "rejected"; readonly failure: unknown };

interface PendingPaneRead {
  readonly outcome: Promise<PaneReadOutcome>;
  timedOut: boolean;
}

interface TimedPaneReadResult {
  readonly text: string | undefined;
  readonly timedOut: boolean;
  readonly lateFailure: boolean;
}

function assertPositiveFinite(value: number, fieldName: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${fieldName} must be a positive finite number`);
  }
}

function assertPositiveInteger(value: number, fieldName: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${fieldName} must be a positive integer`);
  }
}

function normalizePaneText(text: string): string {
  return text
    .replace(ANSI_ESCAPE_SEQUENCE_PATTERN, "")
    .replace(C1_CSI_SEQUENCE_PATTERN, "")
    .replace(/[\u2800-\u28ff]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

const CODEX_PLACEHOLDER = "Ask Codex to do anything";

/** The active input box's text, or undefined when the box cannot be found on the screen. */
function paneInputText(paneText: string): string | undefined {
  const lines = paneText
    .replace(ANSI_ESCAPE_SEQUENCE_PATTERN, "")
    .replace(C1_CSI_SEQUENCE_PATTERN, "")
    .split(/\r?\n/u);
  const codexRows = codexRuledDraftRows(lines);
  if (codexRows !== undefined) {
    const draft = normalizePaneText(codexRows.map((row) => row.trimStart()).join(""));
    // Pane reads are plain text, so the dim suggestion is known only by its words.
    return draft === CODEX_PLACEHOLDER ? "" : draft;
  }
  const footerIndex = lines.findLastIndex((line) => /\bContext\s+\d+%\s+used\b/u.test(line));
  if (footerIndex === -1 || lines.some((line) => /^\s*Select\b/iu.test(line))) {
    return undefined;
  }
  const markerRows = lines.flatMap((line, lineIndex) => {
    const cursorMatch = /^\s*[›❯>]\s?(.*)$/u.exec(line);
    return cursorMatch === null ? [] : [{ lineIndex, text: cursorMatch[1] ?? "" }];
  });
  if (markerRows.length !== 1) {
    return undefined;
  }
  const markerRow = markerRows[0];
  if (markerRow === undefined || markerRow.lineIndex >= footerIndex) {
    return undefined;
  }
  const frameStartIndex = lines
    .slice(0, footerIndex)
    .findLastIndex((line) => line.trim().length === 0) + 1;
  if (markerRow.lineIndex < frameStartIndex) {
    return undefined;
  }
  return normalizePaneText(
    markerRow.text
    + lines
      .slice(markerRow.lineIndex + 1, footerIndex)
      .map((line) => line.trimStart())
      .join(""),
  );
}

/** Rows wrap at any column and a brief's own line breaks render as rows, so whitespace is dropped on both sides. */
function inputHoldsPrompt(inputText: string, promptText: string): boolean {
  const compactPrompt = normalizePaneText(promptText).replace(/\s/gu, "");
  const compactInput = inputText.replace(/\s/gu, "");
  const unescaped = promptText.replace(ANSI_ESCAPE_SEQUENCE_PATTERN, "").replace(C1_CSI_SEQUENCE_PATTERN, "");
  return compactPrompt.length > 0
    && (compactInput === compactPrompt || compactInput === codexPasteMarker(unescaped).replace(/\s/gu, ""));
}

/** How long the box is read for: a first brief's window does not shrink with the delivery timeout. */
function confirmationWindowMs(kickoff: boolean, deliveryTimeoutMs: number): number {
  return kickoff ? OCCURRENCE_KICKOFF_CONFIRMATION_WINDOW_MS : Math.min(deliveryTimeoutMs, OCCURRENCE_PROMPT_CONFIRMATION_WINDOW_MS);
}

/**
 * Left needs a read that held the brief, the Enter nudge, then an empty readable box; held needs the
 * nudge and the brief on the last read. An empty box before the brief is seen is keys not yet painted;
 * for a kickoff, anything else there is a brief still being drawn.
 */
function composerReading(inputText: string | undefined, promptText: string, nudgeSent: boolean, canWait: boolean, kickoff: boolean): "holds" | "left" | "wait" | "unseen" {
  if (inputText !== undefined && inputHoldsPrompt(inputText, promptText)) return "holds";
  if (inputText?.trim() !== "" && (nudgeSent || !kickoff)) return "unseen";
  if (nudgeSent) return "left";
  return canWait ? "wait" : "unseen";
}

function unseenPromptFailure(reading: "left" | "unseen"): Error {
  const unseen = "delivery-unconfirmed: prompt was not visible in the active input box";
  return reading === "left" ? new PromptLeftComposerError(unseen) : new Error(unseen);
}

function submittedTranscript(paneText: string): string | undefined {
  const lines = paneText.replace(ANSI_ESCAPE_SEQUENCE_PATTERN, "").replace(C1_CSI_SEQUENCE_PATTERN, "").split(/\r?\n/u);
  while (lines.at(-1)?.trim() === "") lines.pop();
  // Codex's ruled box can show the same shortcuts hint as Claude, so it is looked for first. Its draft is below the cut.
  const codexBox = codexRuledBox(lines);
  if (codexBox !== undefined) return lines.slice(0, codexBox.promptRow - 1).join("\n");
  const footer = lines.at(-1)?.trim() ?? "";
  const bareRule = (line: string): boolean => /^─{10,}\s*$/u.test(line);
  const upperRule = (line: string): boolean => /^─{10,}(?: [■-◿] (?:low|medium|high|xhigh|max) · \/effort ─+)?\s*$/u.test(line);
  const claudeFooter = claudeFooterIndex(lines);
  if (claudeFooter >= 0) {
    const lower = lines.findLastIndex(bareRule);
    const upper = lines.slice(0, Math.max(0, lower)).findLastIndex(upperRule);
    const content = lines.slice(upper + 1, lower);
    const status = lines.slice(lower + 1, claudeFooter);
    if (upper < 0 || lower < 0 || lines[upper]?.trim().length !== lines[lower]?.trim().length
      || status.length > 3 || status.some(line => bareRule(line) || /^\s*[›❯>]/u.test(line))
      || !/^❯(?:\s|$)/u.test(content[0] ?? "")
      || content.slice(1).some(line => line.trim() !== "" && (!line.startsWith("  ") || /^\s*[›❯>]/u.test(line)))) return undefined;
    return lines.slice(0, upper).join("\n");
  }
  // Codex's status row is configurable (a replica default reads "model · cwd"), and the shortcuts hint can be hidden.
  const hint = /^(?:← for agents · )?\? for shortcuts(?:\s|$)/u.test(footer);
  if (!hint && !/\bContext\s+\d+%\s+used\b/u.test(footer)) return undefined;
  const statusIndex = hint ? lines.length - 2 : lines.length - 1;
  if (!/^ {2}[^\s›❯>]/u.test(lines[statusIndex] ?? "")) return undefined;
  const markerIndex = lines.slice(0, statusIndex).findLastIndex(line => /^›(?:\s|$)/u.test(line));
  const content = lines.slice(markerIndex + 1, statusIndex);
  if (markerIndex < 1 || lines[markerIndex - 1]?.trim() !== ""
    || content.some(line => line.trim() !== "" && (!line.startsWith("  ") || /^\s*(?:[›❯>]|Select\b)/iu.test(line)))) return undefined;
  return lines.slice(0, markerIndex).join("\n");
}

function countNonOverlappingOccurrences(text: string, searchText: string): number {
  if (searchText.length === 0) {
    return 0;
  }
  let occurrenceCount = 0;
  let searchStart = 0;
  while (true) {
    const occurrenceIndex = text.indexOf(searchText, searchStart);
    if (occurrenceIndex === -1) {
      return occurrenceCount;
    }
    occurrenceCount += 1;
    searchStart = occurrenceIndex + searchText.length;
  }
}

function describeFailure(failure: unknown): string {
  if (failure instanceof Error) {
    return failure.message.length > 0 ? failure.message : failure.name;
  }
  const failureText = String(failure);
  return failureText.length > 0 ? failureText : "unknown failure";
}

function daemonKeysForTerminalData(data: string): readonly string[] | undefined {
  switch (data) {
    case "\r":
      return ["enter"];
    case "\t":
      return ["tab"];
    case " ":
      return ["space"];
    case "\x03":
      return ["ctrl+c"];
    case "\x1b":
      return ["escape"];
    case "\x1b[A":
      return ["up"];
    case "\x1b[B":
      return ["down"];
    case "\x1b[C":
      return ["right"];
    case "\x1b[D":
      return ["left"];
    case "\x1b[1;5D":
      return ["ctrl+left"];
    case "up":
    case "down":
    case "left":
    case "right":
    case "enter":
    case "escape":
    case "tab":
    case "space":
    case "ctrl+c":
      return [data];
    case "ctrl+enter":
      return ["ctrl+Enter"];
    default:
      break;
  }

  const keys: string[] = [];
  const characters = [...data];
  for (let characterIndex = 0; characterIndex < characters.length; characterIndex += 1) {
    const character = characters[characterIndex];
    if (character === "\x1b") {
      // Refuse the whole frame before writing: escape fragments would become typed text.
      const escaped = terminalEscapeAt(characters, characterIndex);
      if (escaped === undefined) return undefined;
      keys.push(escaped.key);
      characterIndex += escaped.length - 1;
      continue;
    }
    if (character !== undefined) {
      const key = terminalCharacterKey(character);
      if (key === undefined) return undefined;
      keys.push(key);
    }
  }
  return keys;
}

function terminalEscapeAt(
  characters: readonly string[],
  characterIndex: number,
): Readonly<{ key: string; length: number }> | undefined {
  const nextCharacter = characters[characterIndex + 1];
  const afterNextCharacter = characters[characterIndex + 2];
  if (nextCharacter === "\x1b" && (afterNextCharacter === "[" || afterNextCharacter === "O")) return undefined;
  if (nextCharacter !== undefined && (characterIndex + 2 === characters.length || !["[", "O"].includes(nextCharacter))) {
    const key = terminalCharacterKey(nextCharacter);
    return key === undefined ? undefined : { key: `alt+${key}`, length: 2 };
  }
  const escapeSequence = TERMINAL_ESCAPE_SEQUENCE_PATTERN.exec(characters.slice(characterIndex, characterIndex + 7).join(""))?.[0];
  if (escapeSequence === undefined) return undefined;
  const key = terminalEscapeKey(escapeSequence);
  return key === undefined ? undefined : { key, length: escapeSequence.length };
}

function daemonKeyBatchesForTerminalData(data: string): readonly (readonly string[])[] | undefined {
  const keys = daemonKeysForTerminalData(data);
  if (keys === undefined) return undefined;
  if (!data.endsWith("\r") || keys.at(-1) !== "enter" || keys.length < 2) {
    return [keys];
  }
  return [keys.slice(0, -1), keys.slice(-1)];
}

function terminalCharacterKey(character: string): string | undefined {
  switch (character) {
    case "\r": return "enter";
    case "\t": return "tab";
    case "\x7f": return "backspace";
    case "\x1b": return "escape";
    case " ": return "space";
    case "+": return "plus";
    // Herdr delivers nothing for these as raw characters, and refuses form feed.
    case "\x04": return "ctrl+d";
    case "\x0c": return "ctrl+l";
    case "\x12": return "ctrl+r";
    case "\x15": return "ctrl+u";
    default: return /^\p{White_Space}$/u.test(character) ? undefined : character;
  }
}

export function terminalPasteText(data: string): string | undefined {
  if (!data.startsWith(BRACKETED_PASTE_START) || !data.endsWith(BRACKETED_PASTE_END)) return undefined;
  const body = data.slice(BRACKETED_PASTE_START.length, -BRACKETED_PASTE_END.length);
  return body.includes(BRACKETED_PASTE_START) || body.includes(BRACKETED_PASTE_END) ? undefined : body;
}

function terminalEscapeKey(escapeSequence: string): string | undefined {
  if (escapeSequence === "\x1b[Z") return "shift+tab";
  const arrowSequence = TERMINAL_ARROW_KEY_PATTERN.exec(escapeSequence);
  if (arrowSequence !== null) {
    const arrowName = ["up", "down", "right", "left"][(arrowSequence[2] ?? "").charCodeAt(0) - "A".charCodeAt(0)];
    return arrowName === undefined ? undefined : terminalModifiedKey(arrowName, arrowSequence[1]);
  }
  const functionSequence = TERMINAL_FUNCTION_KEY_PATTERN.exec(escapeSequence);
  if (functionSequence === null) return undefined;
  const letter = functionSequence[1] ?? functionSequence[3];
  const functionNumber = letter === undefined
    ? ["11", "12", "13", "14", "15", "17", "18", "19", "20", "21", "23", "24"].indexOf(functionSequence[4] ?? "") + 1
    : letter.charCodeAt(0) - "P".charCodeAt(0) + 1;
  if (functionNumber === 0) return undefined;
  return terminalModifiedKey(`f${String(functionNumber)}`, functionSequence[2] ?? functionSequence[5]);
}

function terminalModifiedKey(keyName: string, modifier: string | undefined): string {
  const modifierBits = Number(modifier ?? "1") - 1;
  return [
    ...((modifierBits & 4) !== 0 ? ["ctrl"] : []),
    ...((modifierBits & 2) !== 0 ? ["alt"] : []),
    ...((modifierBits & 1) !== 0 ? ["shift"] : []),
    keyName,
  ].join("+");
}

/** The short line for a batch the sidecar will not forward, or undefined when it may go. */
function promptAttachmentRefusal(
  prompt: string,
  attachments: readonly EncodedPromptAttachment[],
): string | undefined {
  if (isSlashPrompt(prompt)) {
    return SLASH_ATTACHMENT_TEXT;
  }
  const problem = checkEncodedPromptAttachments(attachments);
  return problem === undefined ? undefined : promptAttachmentProblemText(problem);
}

function isTerminalKeystroke(message: SessionInputMessage | SessionPromptMessage): boolean {
  return message.type === "session.input" && message.terminalKeystroke === true;
}

export function sessionDeliveryRefusal(
  message: SessionInputMessage | SessionPromptMessage,
  deliveryText = message.type === "session.input" ? message.data : message.prompt,
): ErrorMessage | undefined {
  if (message.type === "session.prompt" && message.sessionCommand === true && message.delivery !== undefined) {
    return createError(message.requestId, "validation-failed", "Session commands cannot set delivery", "delivery");
  }
  const attachments = message.type === "session.prompt" ? message.attachments : undefined;
  // A terminal keystroke can be a space. Echo confirmation requires non-whitespace text.
  if (!isTerminalKeystroke(message) && normalizePaneText(deliveryText).length === 0 && attachments === undefined) {
    const field = message.type === "session.input" ? "data" : "prompt";
    return createError(message.requestId, "validation-failed", `Session ${field} must contain non-whitespace text`, field);
  }
  const refusal = attachments === undefined ? undefined : promptAttachmentRefusal(deliveryText, attachments);
  return refusal === undefined ? undefined : createError(message.requestId, "validation-failed", refusal, "attachments");
}

function routerCodeFromFailure(failure: unknown): ErrorMessage["code"] | undefined {
  if (typeof failure !== "object" || failure === null || !("routerCode" in failure)) {
    return undefined;
  }
  return failure.routerCode === "version-mismatch"
    || failure.routerCode === "not-found"
    || failure.routerCode === "validation-failed"
    || failure.routerCode === "machine-not-connected"
    || failure.routerCode === "session-command-menu-open"
    || failure.routerCode === "delivery-unconfirmed"
    || failure.routerCode === "operator-session-required"
    ? failure.routerCode
    : undefined;
}

/** Carries the rows of a refusal made for text in the input line back to the page that sent the message. */
function withInputLine(error: ErrorMessage, failure: unknown): ErrorMessage {
  return typeof failure === "object" && failure !== null && "inputLine" in failure && failure.inputLine !== undefined
    ? { ...error, inputLine: failure.inputLine as NonNullable<ErrorMessage["inputLine"]> }
    : error;
}

/** Said after a key reached the pane, in words the person needs. */
const PASSED_REASONS: ReadonlySet<string> = new Set(Object.values(MODEL_SWITCH_NOTICES));

function sessionPromptFailure(requestId: string, admission: InputAdmission, failure: unknown, sessionCommand: boolean): ErrorMessage {
  if (failure instanceof PromptAttachmentRefusal) {
    return createError(requestId, failure.routerCode, failure.message);
  }
  const rejectedAdmission = admissionVerdictFromFailure(failure);
  if (rejectedAdmission !== undefined) {
    return createAdmissionError(requestId, admission, rejectedAdmission);
  }
  const code = routerCodeFromFailure(failure);
  if (sessionCommand) {
    return code === "session-command-menu-open" || provesNothingTyped(failure) || PASSED_REASONS.has(describeFailure(failure))
      ? createError(requestId, code ?? "internal", describeFailure(failure))
      : createError(requestId, "delivery-unconfirmed", "Command delivery unknown");
  }
  return createError(requestId, code ?? "internal",
    `Failed to deliver session prompt to pane ${admission.paneId}: ${describeFailure(failure)}`);
}

function provesNothingTyped(failure: unknown): failure is { nothingTyped: true; composerBusy?: boolean; refusal?: string } {
  return typeof failure === "object" && failure !== null && "nothingTyped" in failure && failure.nothingTyped === true;
}

function releaseRefusedPrompt(failure: unknown, askImages: boolean, onNotTyped: SessionPromptContext["onPromptNotTyped"]): boolean {
  const refused = failure instanceof PromptAttachmentRefusal && failure.routerCode !== "delivery-unconfirmed";
  if (provesNothingTyped(failure)) onNotTyped?.(failure.composerBusy === true, failure.refusal);
  else if (refused && askImages) onNotTyped?.(false);
  return provesNothingTyped(failure) || refused || admissionVerdictFromFailure(failure) !== undefined;
}

function admissionVerdictFromFailure(
  failure: unknown,
): Exclude<InputAdmissionVerdict, { readonly kind: "ok" }> | undefined {
  const verdict = typeof failure === "object" && failure !== null && "admissionVerdict" in failure
    ? failure.admissionVerdict
    : undefined;
  return typeof verdict === "object" && verdict !== null && "kind" in verdict && verdict.kind !== "ok"
    ? verdict as Exclude<InputAdmissionVerdict, { readonly kind: "ok" }>
    : undefined;
}

function createError(
  requestId: string,
  code: ErrorMessage["code"],
  message: string,
  fieldPath?: string,
): ErrorMessage {
  return errorSchema.parse({
    type: "error",
    requestId,
    code,
    message,
    ...(fieldPath === undefined ? {} : { fieldPath }),
  });
}

/** Stop and Clear line are the operator's own, and each is exactly one key. */
function refusesMarkedKeys(message: SessionKeysMessage, origin: InputOrigin): boolean {
  if (message.cancelWaiting !== undefined) {
    return origin !== "operator" || message.effort === true || message.guardedStop === true || message.clearLine !== undefined
      || message.data !== "\x1b[A" || message.occurrenceId === undefined;
  }
  if (message.guardedStop !== true && message.clearLine === undefined) return false;
  if (origin !== "operator" || message.effort === true) return true;
  if (message.clearLine === undefined) return message.data !== "\x1b";
  return message.guardedStop === true || message.data !== "\x15" || message.occurrenceId === undefined;
}

/**
 * Automation input waits for a published input state that is not unknown; the operator's own
 * input does not. Without a feed to ask (lookup absent) there is nothing to refuse on.
 */
function refusesAutomation(
  origin: InputOrigin | undefined,
  publishedState: (() => AgentStateMessage["state"] | undefined) | undefined,
): boolean {
  if (origin === "operator" || publishedState === undefined) {
    return false;
  }
  const inputState = publishedState();
  return inputState === undefined || inputState === "unknown";
}

function sendsAtOnce({ origin, occurrenceId, sender }: Readonly<{ origin?: InputOrigin | undefined; occurrenceId?: string | undefined; sender?: PromptSender | undefined }>): boolean {
  return (origin === "automation" || sender?.via === "ask") && occurrenceId !== undefined;
}

function skipsQueueBaseline(message: SessionPromptMessage, origin: InputOrigin, sender: PromptSender | undefined): boolean {
  return message.delivery === "queue" && !sendsAtOnce({ origin, occurrenceId: message.occurrenceId, sender });
}

/** The text to type, with its sender line; undefined when that line is required and no sender was recorded. */
function typedPrompt(prompt: string, claim: ClaimedDelivery | undefined, senderLine: SessionPromptContext["senderLine"]): string | undefined {
  if (claim === undefined) return senderLine === undefined ? prompt : undefined;
  if (senderLine === undefined) return prependPromptSenderLine(prompt, claim.sender, claim.deliveryId, claim.notice);
  // Also before a "/" text, so another agent's text can never run as a command.
  return `${formatPromptSenderLine(claim.sender, claim.deliveryId, claim.notice, senderLine.answerNeeded)}\n${prompt}`;
}

/**
 * What the machine checks before it types. Reports and answers (automation to a named occurrence) are typed at
 * once like herdr agent prompt, busy or not; a command is typed only over an idle, empty composer.
 */
function screenCheck(admission: InputAdmission, requestId: string, idleEmpty: SessionPromptContext["idleEmpty"], proof?: true, requireIdleComposer?: true) {
  if (requireIdleComposer) return { requireIdleComposer, requestId };
  if (idleEmpty !== undefined) return { requireIdleEmpty: idleEmpty, requestId, ...(proof ? { requireSubmissionProof: true } : {}) };
  return sendsAtOnce(admission) ? { requestId } : { composerGuard: admission.origin !== "operator", requestId };
}

/** A refusal after earlier dispatches landed says so, so the caller never retypes what arrived. */
function withPartialDelivery(error: ErrorMessage, writtenBatches: number, totalBatches: number): ErrorMessage {
  if (writtenBatches === 0) {
    return error;
  }
  return createError(
    error.requestId ?? "",
    error.code,
    `${error.message}; ${String(writtenBatches)} of ${String(totalBatches)} key writes ${WRITES_LANDED_PHRASE} before the refusal`,
    error.fieldPath,
  );
}

function sessionPaneNotFound(message: SessionInputMessage | SessionKeysMessage | SessionPromptMessage): ErrorMessage {
  if (message.type === "session.prompt" && message.sessionCommand === true) return createError(message.requestId, "not-found", "Agent session changed");
  return createError(
    message.requestId,
    "not-found",
    message.occurrenceId === undefined
      ? `Session ${message.sessionId} on node ${message.nodeId} has no pane locator`
      : `Occurrence ${message.occurrenceId} on node ${message.nodeId} no longer runs session ${message.sessionId}`,
  );
}

/** The error code a caller receives for a refused admission; a moved pane reads as not-found. */
export function admissionErrorCode(
  verdict: Exclude<InputAdmissionVerdict, { readonly kind: "ok" }>,
): ErrorMessage["code"] {
  if (verdict.kind === "input-unconfirmed") return "operator-session-required";
  return verdict.kind === "no-lease" || verdict.kind === "stale-owner" || verdict.kind === "operator-session-required" || verdict.kind === "unauthorized"
    ? verdict.kind
    : "not-found";
}

function expiredCredential(origin: InputOrigin | undefined): InputAdmissionVerdict {
  return { kind: origin === "operator" ? "unauthorized" : "no-lease" };
}

function createAdmissionError(
  requestId: string,
  admission: InputAdmission,
  verdict: Exclude<InputAdmissionVerdict, { readonly kind: "ok" }>,
): ErrorMessage {
  return createError(requestId, admissionErrorCode(verdict), admissionErrorText(admission, verdict));
}

function admissionErrorText(
  admission: InputAdmission,
  verdict: Exclude<InputAdmissionVerdict, { readonly kind: "ok" }>,
): string {
  if (verdict.kind === "session-changed") return "Agent session changed";
  if (verdict.kind === "unauthorized") return "Operator sign-in required";
  if (verdict.kind === "no-lease") {
    return `Owner ${admission.ownerId} does not hold an input lease for session ${admission.sessionId} on node ${admission.nodeId}`;
  }
  if (verdict.kind === "stale-owner") {
    return `Input epoch ${admission.epoch} is stale for session ${admission.sessionId} on node ${admission.nodeId}; current owner is ${verdict.ownerId} and current epoch is ${String(verdict.epoch)}`;
  }
  if (verdict.kind === "not-found") {
    return `Session ${admission.sessionId} on node ${admission.nodeId} has no pane locator`;
  }
  if (verdict.kind === "operator-session-required") {
    return `Session ${admission.sessionId} on node ${admission.nodeId} has an unknown input state, so only the operator's own session may type into it`;
  }
  if (verdict.kind === "input-unconfirmed") return INPUT_UNCONFIRMED_TEXT;
  return `Session ${admission.sessionId} on node ${admission.nodeId} moved from pane ${admission.paneId} to pane ${verdict.paneId}`;
}

export class SessionInputHandler {
  readonly #questionNeedsOpen: SessionInputHandlerOptions["questionNeedsOpen"];
  readonly #onFollowUpWritten: SessionInputHandlerOptions["onFollowUpWritten"];
  readonly #promptSender: PromptSenderRecorder | undefined;
  readonly #sentImages: SessionInputHandlerOptions["sentImages"];
  readonly #leases: LeaseRegistry;
  readonly #locator: SessionLocator;
  readonly #isConnectedFor: ((nodeId: string) => boolean) | undefined;
  readonly #isReadyForPrompt: SessionInputHandlerOptions["isReadyForPrompt"];
  readonly #onReconnect: SessionInputHandlerOptions["onReconnect"];
  readonly #occurrenceLocator: OccurrenceLocator | undefined;
  readonly #port: DaemonInputPort;
  readonly #inputStateFor: SessionInputHandlerOptions["inputStateFor"];
  readonly #inputStateForAgent: SessionInputHandlerOptions["inputStateForAgent"];
  readonly #inputUnconfirmedForAgent: SessionInputHandlerOptions["inputUnconfirmedForAgent"];
  readonly #observer: PaneObserver;
  readonly #readScreen: SessionInputHandlerOptions["readScreen"];
  readonly #occupiedLineReason: SessionInputHandlerOptions["occupiedLineReason"];
  readonly #deliveryTimeoutMs: number;
  readonly #pollIntervalMs: number;
  readonly #observationLines: number;
  readonly #now: () => number;
  readonly #activity: SessionActivitySource | undefined;
  readonly #timer: InputTimer;
  readonly #sessionChains = new Map<string, Promise<void>>();
  readonly #sessionInFlightFrames = new Map<string, number>();
  readonly #activeWatches = new Map<PromptStartWatch, TrackedPromptWatch>();
  #promptSequence = 0;

  public constructor(options: SessionInputHandlerOptions) {
    this.#questionNeedsOpen = options.questionNeedsOpen;
    this.#onFollowUpWritten = options.onFollowUpWritten;
    this.#promptSender = options.promptSender;
    this.#sentImages = options.sentImages;
    assertPositiveFinite(options.deliveryTimeoutMs, "deliveryTimeoutMs");
    assertPositiveFinite(options.pollIntervalMs, "pollIntervalMs");
    assertPositiveInteger(options.observationLines, "observationLines");
    this.#leases = options.leases;
    this.#locator = options.locator;
    this.#isConnectedFor = options.isConnectedFor;
    this.#isReadyForPrompt = options.isReadyForPrompt;
    this.#onReconnect = options.onReconnect;
    this.#occurrenceLocator = options.occurrenceLocator;
    this.#port = options.port;
    this.#inputStateFor = options.inputStateFor;
    this.#inputStateForAgent = options.inputStateForAgent;
    this.#inputUnconfirmedForAgent = options.inputUnconfirmedForAgent;
    this.#observer = options.observer;
    this.#readScreen = options.readScreen;
    this.#occupiedLineReason = options.occupiedLineReason;
    this.#deliveryTimeoutMs = options.deliveryTimeoutMs;
    this.#pollIntervalMs = options.pollIntervalMs;
    this.#observationLines = options.observationLines;
    this.#now = options.now ?? (() => performance.now());
    this.#activity = options.activity;
    this.#timer = options.timer ?? realInputTimer;
    this.#leases.onLeaseEvent((event) => this.#applyLeaseEventToWatches(event));
  }

  /**
   * `onLatePromptSettled` hears a prompt whose write the daemon confirmed only after the reply
   * already said it was unconfirmed; `onPromptDelivered` hears the delivered stage before the
   * returned message settles the prompt. Aborting `signal` ends the prompt's start watch.
   * `onPromptNotTyped` hears a prompt write the machine proved never reached the pane.
   * With `receiptOnly`, the write receipt settles the prompt without waiting for a turn to start.
   * A first brief refused over an occupied input line is sent again until `signal` ends its start.
   */
  public async handleClientMessage(
    message: SessionInputMessage | SessionPromptMessage,
    ownerId: string,
    onLatePromptSettled?: (message: PromptPendingMessage) => void,
    onPromptDelivered?: (message: PromptDeliveredMessage) => void,
    signal?: AbortSignal,
    origin: InputOrigin = "automation",
    takeover?: TakeoverStep,
    onPromptWriteIssued?: () => void,
    onPromptNotTyped?: (composerBusy: boolean, refusal?: string) => void,
    { receiptOnly = false, current, observeWireSend = false, ...dispatch }: Pick<SessionPromptContext, "receiptOnly" | "kickoff" | "current" | "canDispatch" | "beforeDispatch" | "expectedTerminalId" | "sender" | "idleEmpty" | "notice" | "respectDraft" | "atRest" | "onLineOccupied" | "onInputUnconfirmed" | "senderLine" | "submissionProof" | "failedTurn" | "requireIdleComposer"> & { observeWireSend?: boolean } = {},
  ): Promise<ServerMessage> {
    const deliveryText = message.type === "session.input" ? message.data : message.prompt;
    const refusal = sessionDeliveryRefusal(message, deliveryText);
    if (refusal !== undefined) return refusal;

    const sequence = message.type === "session.prompt" ? this.#reservePromptSequence() : undefined;
    const sessionChainKey = JSON.stringify([message.nodeId, message.sessionId]);
    let lineOccupied = false;
    const deliver = (reconnectDeadline: number): Promise<ServerMessage> => {
      if (current?.() === false) return Promise.resolve(createError(message.requestId, "unauthorized", "Operator sign-in required"));
      const outcome = takenOver(message, takeover);
      return "refused" in outcome
        ? Promise.resolve(outcome.refused)
        : this.#handleValidatedMessage(
            outcome.deliver,
            ownerId,
            deliveryText,
            { reconnectDeadline, sequence, onLatePromptSettled, onPromptDelivered, signal, current, onPromptNotTyped, receiptOnly, ...dispatch,
              onLineOccupied: () => { lineOccupied = true; dispatch.onLineOccupied?.(); },
              onPromptWriteIssued: observeWireSend ? undefined : onPromptWriteIssued,
              onWriteSent: observeWireSend ? onPromptWriteIssued : undefined },
            origin,
          );
    };
    if (isStrict(dispatch.idleEmpty) && message.occurrenceId !== undefined) {
      const reconnectDeadline = this.#now() + this.#deliveryTimeoutMs;
      const send = () => deliver(reconnectDeadline);
      return this.runInAgentOrder(message.nodeId, message.sessionId, message.occurrenceId, send);
    }
    const send = () => {
      const reconnectDeadline = this.#now() + this.#deliveryTimeoutMs;
      return this.#enqueueSessionFrame(sessionChainKey, message.requestId, () => deliver(reconnectDeadline));
    };
    let answer = await send();
    // Each wait is outside the session's order, so other input still reaches the agent.
    while (lineOccupied && signal !== undefined && !signal.aborted && (dispatch.kickoff === true || this.#isFirstPrompt(message, undefined))) {
      await this.#waitFor(OCCUPIED_LINE_RETRY_MS, abortOf(signal));
      if (signal.aborted) break;
      lineOccupied = false;
      answer = await send();
    }
    return answer;
  }

  /**
   * Why nothing but the operator's own input may be typed at this session now, read from its screen; undefined when
   * it may. A working agent takes text as it comes. An agent that is not on the feed cannot be read.
   */
  public async occupiedLine(
    { nodeId, sessionId, occurrenceId }: OccurrenceTarget & Readonly<{ sessionId: string }>,
    { whileWorking = false, atRest = false, strict = false }: Readonly<{ whileWorking?: boolean; atRest?: boolean; strict?: boolean }> = {},
  ): Promise<string | undefined> {
    const session = this.#locateSessionPane(nodeId, sessionId, occurrenceId);
    if (this.#readScreen === undefined || this.#occupiedLineReason === undefined) return strict ? PANE_UNREAD_TEXT : undefined;
    if (session === undefined) return PANE_UNREAD_TEXT;
    const agent = this.#occupantOf(nodeId, session.occurrenceId);
    const working = agent?.agentStatus === "working";
    const kind = supportedAgentKindFor(agent?.agentKind);
    if (working && atRest && kind === "gemini") return NO_COMPOSER_TEXT;
    if (working && !whileWorking && !strict) return undefined;
    try {
      const screen = await this.#readScreen(nodeId, session.paneId);
      if (strict) return readStrictInputLine(kind, screen).state === "empty" ? undefined : "Input line is occupied or unreadable";
      return this.#occupiedLineReason(screen, kind, working, atRest);
    } catch (failure: unknown) {
      return `${PANE_UNREAD_TEXT}: ${describeFailure(failure)}`;
    }
  }

  /** The rows in a Claude agent's input line, on a machine whose Clear line can empty it; undefined without any. */
  async #heldInputLine({ nodeId, sessionId, occurrenceId }: OccurrenceTarget & Readonly<{ sessionId: string }>): Promise<InputLineRows | undefined> {
    const session = this.#locateSessionPane(nodeId, sessionId, occurrenceId);
    if (this.#readScreen === undefined || session === undefined || this.#port.clearLineOffered?.(nodeId) !== true) return undefined;
    const kind = this.#occupantOf(nodeId, session.occurrenceId)?.agentKind;
    if (kind !== "claude" && kind !== "gemini") return undefined;
    // An unread screen leaves the menu refusal, which types nothing either.
    const screen = await this.#readScreen(nodeId, session.paneId)
      .catch((failure: unknown) => new Error(`Input line unread: ${describeFailure(failure)}`));
    const line = typeof screen === "string" ? readAgentInputLine(kind, screen) : undefined;
    return line?.state === "text" ? inputLineRows(line.rows) : undefined;
  }

  #occupantOf(nodeId: string, occurrenceId: string | undefined): LocatedOccurrence | undefined {
    return occurrenceId === undefined ? undefined : this.#occurrenceLocator?.locateOccurrence(nodeId, occurrenceId);
  }

  /** The last step before a write that is not the operator's: the refusal, with nothing typed, or undefined to type. */
  async #refuseOccupiedLine(
    message: SessionInputMessage | SessionKeysMessage | SessionPromptMessage, paneId: string, operationName: string,
    checked: boolean, prompt?: Pick<SessionPromptContext, "notice" | "idleEmpty" | "onLineOccupied" | "respectDraft" | "atRest">,
  ): Promise<ErrorMessage | undefined> {
    // The connector's strict read is the only screen check a command takes.
    if (!checked || prompt?.notice === true || prompt?.idleEmpty !== undefined) return undefined;
    const reason = await this.occupiedLine(message, { strict: prompt?.respectDraft === true, atRest: prompt?.atRest === true });
    if (reason === undefined) return undefined;
    prompt?.onLineOccupied?.();
    return createError(message.requestId, "operator-session-required",
      `Failed to deliver session ${operationName} to pane ${paneId}: Prompt not typed on machine ${message.nodeId}: ${reason}`);
  }

  public async deliverKeys(
    message: SessionKeysMessage,
    ownerId: string,
    origin: InputOrigin = "automation",
    takeover?: TakeoverStep,
    current?: () => boolean,
  ): Promise<ServerMessage> {
    if (refusesMarkedKeys(message, origin)) return createError(message.requestId, "validation-failed", "Not sent");
    if (message.effort === true) {
      if (origin !== "operator") {
        return createError(message.requestId, "operator-session-required", "Effort requires an operator session");
      }
      if (message.takeover === true || takeover !== undefined) {
        return createError(message.requestId, "validation-failed", "Effort cannot take over a session", "takeover");
      }
      if (message.data !== "\x1b[1;2A" && message.data !== "\x1b[1;2B") {
        return createError(message.requestId, "validation-failed", "Unsupported effort key", "data");
      }
    }
    if (message.data.length === 0) {
      return createError(
        message.requestId,
        "validation-failed",
        "Session keys data must be non-empty",
        "data",
      );
    }
    const dataBytes = Buffer.byteLength(message.data, "utf8");
    if (dataBytes > MAX_SESSION_KEYS_BYTES) {
      return createError(
        message.requestId,
        "validation-failed",
        `Session keys data exceeds the ${String(MAX_SESSION_KEYS_BYTES / 1024)} KiB per-frame cap`,
        "data",
      );
    }

    // Enter can submit whatever the terminal typed, so a keys write with it is ordered as a prompt.
    const sequence = message.data.includes("\r") ? this.#reservePromptSequence() : undefined;
    const sessionChainKey = JSON.stringify([message.nodeId, message.sessionId]);
    const deliver = () => {
      if (current?.() === false) return Promise.resolve(createError(message.requestId, "unauthorized", "Operator sign-in required"));
      const outcome = takenOver(message, takeover);
      return "refused" in outcome
        ? Promise.resolve(outcome.refused)
        : this.#deliverKeys(outcome.deliver, ownerId, sequence, origin, current);
    };
    // A clear or a cancel takes the agent's whole order, so no message is typed between its read and its keys.
    return (message.clearLine !== undefined || message.cancelWaiting !== undefined) && message.occurrenceId !== undefined
      ? this.runInAgentOrder(message.nodeId, message.sessionId, message.occurrenceId, deliver)
      : this.#enqueueSessionFrame(sessionChainKey, message.requestId, deliver);
  }

  /**
   * For a complete prompt, `onPromptDelivered` hears keys.accepted as the delivered stage and the
   * returned message settles it as prompt.accepted or prompt.pending. Without that listener no
   * start is watched and keys.accepted is returned. Aborting `signal` ends the watch.
   * `onLatePromptSettled` hears prompt.pending when a lost reply turns out to have been accepted.
   */
  public async deliverOccurrenceKeys(
    message: OccurrenceKeysMessage,
    ownerId: string,
    onPromptDelivered?: (message: KeysAcceptedMessage) => void,
    signal?: AbortSignal,
    onLatePromptSettled?: (message: PromptPendingMessage) => void,
    origin: InputOrigin = "automation",
    takeover?: TakeoverStep,
    onPromptWriteIssued?: () => void,
    current?: () => boolean,
    dispatch: Pick<OccurrencePromptContext, "kickoff" | "sender"> = {},
  ): Promise<ServerMessage> {
    if (message.data.length === 0) {
      return createError(message.requestId, "validation-failed", "Occurrence keys data must be non-empty", "data");
    }
    if (Buffer.byteLength(message.data, "utf8") > MAX_SESSION_KEYS_BYTES) {
      return createError(
        message.requestId,
        "validation-failed",
        `Occurrence keys data exceeds the ${String(MAX_SESSION_KEYS_BYTES / 1024)} KiB per-frame cap`,
        "data",
      );
    }
    const sequence = message.data.includes("\r") ? this.#reservePromptSequence() : undefined;
    const occurrenceChainKey = JSON.stringify([message.nodeId, message.occurrenceId]);
    return this.#enqueueSessionFrame(
      occurrenceChainKey,
      message.requestId,
      () => {
        if (current?.() === false) return Promise.resolve(createError(message.requestId, "unauthorized", "Operator sign-in required"));
        const outcome = takenOver(message, takeover);
        return "refused" in outcome
          ? Promise.resolve(outcome.refused)
          : this.#deliverOccurrenceKeys(
              outcome.deliver,
              ownerId,
              { sequence, onPromptDelivered, onLatePromptSettled, signal, onPromptWriteIssued, current, ...dispatch },
              origin,
            );
      },
    );
  }

  /** Runs an operation on a session in turn with that session's input frames, as answers do. */
  public runInSessionOrder(
    nodeId: string,
    sessionId: string,
    requestId: string,
    operation: () => Promise<ServerMessage>,
  ): Promise<ServerMessage> {
    return this.#enqueueSessionFrame(JSON.stringify([nodeId, sessionId]), requestId, operation);
  }

  /**
   * Runs an operation in turn with every input frame for one agent, by session and by occurrence,
   * so no frame lands between the operation's read of the pane and its write (CAI-2354). An agent
   * with no session has only its occurrence chain.
   */
  public runInAgentOrder<Result>(
    nodeId: string,
    sessionId: string | undefined,
    occurrenceId: string,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    // Every chain is taken now, so a frame that arrives after this call always waits for it.
    const chainKeys = [
      ...(sessionId === undefined ? [] : [JSON.stringify([nodeId, sessionId])]),
      JSON.stringify([nodeId, occurrenceId]),
    ];
    const ran = Promise.all(chainKeys.map((chainKey) => this.#sessionChains.get(chainKey) ?? Promise.resolve())).then(operation);
    const continuedChain = ran.then(() => undefined, () => undefined);
    for (const chainKey of chainKeys) {
      this.#sessionChains.set(chainKey, continuedChain);
      void continuedChain.then(() => {
        if (this.#sessionChains.get(chainKey) === continuedChain) {
          this.#sessionChains.delete(chainKey);
        }
      });
    }
    return ran;
  }

  #enqueueSessionFrame(
    sessionChainKey: string,
    requestId: string,
    operation: () => Promise<ServerMessage>,
  ): Promise<ServerMessage> {
    const inFlightFrameCount = this.#sessionInFlightFrames.get(sessionChainKey) ?? 0;
    if (inFlightFrameCount >= MAX_IN_FLIGHT_FRAMES_PER_SESSION) {
      return Promise.resolve(createError(
        requestId,
        "input-overloaded",
        `Session input already has ${String(MAX_IN_FLIGHT_FRAMES_PER_SESSION)} in-flight frames`,
      ));
    }
    this.#sessionInFlightFrames.set(sessionChainKey, inFlightFrameCount + 1);

    const previousChain = this.#sessionChains.get(sessionChainKey) ?? Promise.resolve();
    const request = previousChain.then(operation);
    const continuedChain = request.then(
      () => undefined,
      () => undefined,
    );
    this.#sessionChains.set(sessionChainKey, continuedChain);
    void continuedChain.then(() => {
      if (this.#sessionChains.get(sessionChainKey) === continuedChain) {
        this.#sessionChains.delete(sessionChainKey);
      }
      const remainingFrameCount = (this.#sessionInFlightFrames.get(sessionChainKey) ?? 1) - 1;
      if (remainingFrameCount === 0) {
        this.#sessionInFlightFrames.delete(sessionChainKey);
      } else {
        this.#sessionInFlightFrames.set(sessionChainKey, remainingFrameCount);
      }
    });
    return request;
  }

  async #deliverKeys(
    message: SessionKeysMessage,
    ownerId: string,
    sequence: number | undefined,
    origin: InputOrigin,
    current: (() => boolean) | undefined,
  ): Promise<ServerMessage> {
    const key: LeaseKey = { nodeId: message.nodeId, sessionId: message.sessionId };
    const authorization = this.#leases.authorizeInput(key, ownerId, message.epoch);
    if (!authorization.ok) {
      const authorizationMessage = authorization.reason === "stale-owner"
        ? `Input epoch ${message.epoch} is stale for session ${message.sessionId} on node ${message.nodeId}; current owner is ${authorization.ownerId} and current epoch is ${String(authorization.epoch)}`
        : `Owner ${ownerId} does not hold an input lease for session ${message.sessionId} on node ${message.nodeId}`;
      return createError(message.requestId, authorization.reason, authorizationMessage);
    }

    const session = this.#locateSessionPane(message.nodeId, message.sessionId, message.occurrenceId);
    if (session === undefined) {
      return sessionPaneNotFound(message);
    }

    const admission: InputAdmission = {
      nodeId: message.nodeId,
      sessionId: message.sessionId,
      paneId: session.paneId,
      ...(message.occurrenceId === undefined ? {} : { occurrenceId: message.occurrenceId }),
      ownerId,
      epoch: message.epoch,
      origin,
    };
    const admit = () => this.#validateAdmission(admission, message.effort === true, current);
    const admissionVerdict = admit();
    if (admissionVerdict.kind !== "ok") {
      return createAdmissionError(message.requestId, admission, admissionVerdict);
    }
    const admissionValidator: InputAdmissionValidator = {
      inputAdmission: admission,
      admit,
    };
    // A feed agent is keyed by its terminal, so this names the terminal the occurrence holds.
    const marked = this.#deliverMarkedKeys(message, admissionValidator, session.agentId);
    if (marked !== undefined) return await marked;
    const pasteText = terminalPasteText(message.data);
    const keyBatches = pasteText === undefined ? daemonKeyBatchesForTerminalData(message.data) : [];
    if (keyBatches === undefined) {
      return createError(message.requestId, "validation-failed", "Unsupported terminal key", "data");
    }
    // The effort keys are the operator's own, but Claude would read them inside a draft or a menu.
    const effortOnClaude = message.effort === true && this.#occupantOf(message.nodeId, session.occurrenceId)?.agentKind === "claude";
    const occupied = await this.#refuseOccupiedLine(message, session.paneId, "keys", origin !== "operator" || effortOnClaude);
    if (occupied !== undefined) return occupied;
    let writtenBatches = 0;
    try {
      if (pasteText !== undefined) {
        await this.#port.sendText(message.nodeId, session.paneId, pasteText, admissionValidator);
      }
      for (const keyBatch of keyBatches) {
        await this.#port.sendKeys(
          message.nodeId,
          session.paneId,
          keyBatch,
          admissionValidator,
        );
        writtenBatches += 1;
        if (session.occurrenceId !== undefined && keyBatch.some(key => key === "enter" || key === "ctrl+Enter")) {
          this.#onFollowUpWritten?.(message.nodeId, session.occurrenceId);
        }
      }
    } catch (failure: unknown) {
      const rejectedAdmission = admissionVerdictFromFailure(failure);
      if (rejectedAdmission !== undefined) {
        return withPartialDelivery(
          createAdmissionError(message.requestId, admission, rejectedAdmission),
          writtenBatches,
          keyBatches.length,
        );
      }
      return createError(
        message.requestId,
        routerCodeFromFailure(failure) ?? "internal",
        `Failed to deliver session keys to pane ${session.paneId}: ${describeFailure(failure)}`,
      );
    }
    if (sequence !== undefined) {
      this.#supersedePredecessors({ sequence, paneId: session.paneId, leaseKey: key });
    }

    const acceptedMessage: KeysAcceptedMessage = keysAcceptedSchema.parse({
      type: "keys.accepted",
      requestId: message.requestId,
      nodeId: message.nodeId,
      sessionId: message.sessionId,
    });
    return acceptedMessage;
  }

  /** Stop and Clear line leave by their own path; undefined for every other keys write. */
  #deliverMarkedKeys(message: SessionKeysMessage, validator: InputAdmissionValidator, terminalId: string | undefined): Promise<ServerMessage> | undefined {
    if (message.guardedStop === true) return this.#deliverStop(message.requestId, validator);
    if (message.cancelWaiting !== undefined) {
      return this.#deliverCancel(message.requestId, message.cancelWaiting.sendIds, { ...validator, ...(terminalId === undefined ? {} : { expectedTerminalId: terminalId }) });
    }
    if (message.clearLine === undefined) return undefined;
    const held = terminalId === undefined ? validator : { ...validator, expectedTerminalId: terminalId };
    return this.#deliverClearLine(message.requestId, message.clearLine.rows, held);
  }

  async #deliverStop(requestId: string, validator: InputAdmissionValidator): Promise<ServerMessage> {
    const { nodeId, paneId, sessionId } = validator.inputAdmission;
    try {
      const deliveryNote = await this.#port.sendKeys(nodeId, paneId, ["escape"], { ...validator, guardedStop: true });
      return keysAcceptedSchema.parse({
        type: "keys.accepted", requestId, nodeId, sessionId,
        ...(typeof deliveryNote === "string" ? { deliveryNote } : {}),
      });
    } catch (failure: unknown) {
      const code = routerCodeFromFailure(failure);
      if (code === "delivery-unconfirmed") return createError(requestId, code, "Stop unconfirmed");
      const notice = failure instanceof Error && [...STOP_REFUSAL_NOTICES.values()].includes(failure.message)
        ? failure.message : "Not sent";
      return createError(requestId, code ?? "internal", notice);
    }
  }

  async #deliverCancel(requestId: string, sendIds: readonly string[], validator: InputAdmissionValidator): Promise<ServerMessage> {
    const { nodeId, paneId, sessionId } = validator.inputAdmission;
    try {
      const receipt = await this.#port.sendKeys(nodeId, paneId, ["up"], { ...validator, cancelSendIds: sendIds });
      if (typeof receipt !== "object" || !("cancel" in receipt)) return createError(requestId, "delivery-unconfirmed", "Cancel unconfirmed");
      return keysAcceptedSchema.parse({ type: "keys.accepted", requestId, nodeId, sessionId, ...receipt });
    } catch (failure: unknown) {
      const rejectedAdmission = admissionVerdictFromFailure(failure);
      if (rejectedAdmission !== undefined) return createAdmissionError(requestId, validator.inputAdmission, rejectedAdmission);
      const code = routerCodeFromFailure(failure);
      return createError(requestId, code ?? "internal", provesNothingTyped(failure) && failure instanceof Error ? failure.message : "Cancel unconfirmed");
    }
  }

  async #deliverClearLine(requestId: string, rows: readonly string[], validator: InputAdmissionValidator): Promise<ServerMessage> {
    const { nodeId, paneId, sessionId } = validator.inputAdmission;
    try {
      const inputLine = await this.#port.sendKeys(nodeId, paneId, ["ctrl+u"], { ...validator, clearLineRows: rows });
      // A receipt with no reading says nothing about the line.
      if (typeof inputLine !== "object" || "cancel" in inputLine) return createError(requestId, "delivery-unconfirmed", "Clear unconfirmed");
      return keysAcceptedSchema.parse({ type: "keys.accepted", requestId, nodeId, sessionId, inputLine });
    } catch (failure: unknown) {
      const rejectedAdmission = admissionVerdictFromFailure(failure);
      if (rejectedAdmission !== undefined) return createAdmissionError(requestId, validator.inputAdmission, rejectedAdmission);
      const code = routerCodeFromFailure(failure);
      // Only a refusal that typed nothing has words of its own; any other failure may follow a key.
      return createError(requestId, code ?? "internal", provesNothingTyped(failure) && failure instanceof Error ? failure.message : "Clear unconfirmed");
    }
  }

  async #deliverOccurrenceKeys(
    message: OccurrenceKeysMessage,
    ownerId: string,
    prompt: OccurrencePromptContext,
    origin: InputOrigin,
  ): Promise<ServerMessage> {
    const occurrence = this.#occurrenceLocator?.locateOccurrence(
      message.nodeId,
      message.occurrenceId,
    );
    if (occurrence === undefined || occurrence.agentId !== message.agentId) {
      return createError(
        message.requestId,
        "not-found",
        `Occurrence ${message.occurrenceId} on node ${message.nodeId} is no longer present`,
      );
    }
    if (occurrence.sessionId !== null) {
      return createError(
        message.requestId,
        "not-found",
        `Occurrence ${message.occurrenceId} now has session route /agents/${occurrence.sessionId}`,
      );
    }
    const key = occurrenceLeaseKey(message.nodeId, message.occurrenceId);
    const authorization = this.#leases.authorizeInput(key, ownerId, message.epoch);
    if (!authorization.ok) {
      const authorizationMessage = authorization.reason === "stale-owner"
        ? `Input epoch ${message.epoch} is stale for occurrence ${message.occurrenceId} on node ${message.nodeId}; current owner is ${authorization.ownerId} and current epoch is ${String(authorization.epoch)}`
        : `Owner ${ownerId} does not hold an input lease for occurrence ${message.occurrenceId} on node ${message.nodeId}`;
      return createError(message.requestId, authorization.reason, authorizationMessage);
    }
    const admissionValidator: InputAdmissionValidator = {
      inputAdmission: {
        nodeId: message.nodeId,
        sessionId: key.sessionId,
        paneId: occurrence.paneId,
        ownerId,
        epoch: message.epoch,
        origin,
      },
      admit: () => {
        if (prompt.current?.() === false) return expiredCredential(origin);
        const currentOccurrence = this.#occurrenceLocator?.locateOccurrence(
          message.nodeId,
          message.occurrenceId,
        );
        if (
          currentOccurrence === undefined
          || currentOccurrence.agentId !== message.agentId
          || currentOccurrence.sessionId !== null
        ) {
          return { kind: "not-found" };
        }
        if (currentOccurrence.paneId !== occurrence.paneId) {
          return { kind: "moved", paneId: currentOccurrence.paneId };
        }
        const currentAuthorization = this.#leases.authorizeInput(key, ownerId, message.epoch);
        if (currentAuthorization.ok) {
          const unconfirmed = this.#unconfirmedInput(origin, message.nodeId, message.agentId);
          if (unconfirmed !== undefined) return unconfirmed;
          const agentState = this.#inputStateForAgent;
          return refusesAutomation(origin, agentState && (() => agentState(message.nodeId, message.agentId)))
            ? { kind: "operator-session-required" }
            : { kind: "ok" };
        }
        if (currentAuthorization.reason === "no-lease") {
          return { kind: "no-lease" };
        }
        if (
          currentAuthorization.ownerId === undefined
          || currentAuthorization.epoch === undefined
        ) {
          throw new Error("stale-owner authorization must include the current owner and epoch");
        }
        return {
          kind: "stale-owner",
          ownerId: currentAuthorization.ownerId,
          epoch: currentAuthorization.epoch,
        };
      },
    };
    const admissionVerdict = admissionValidator.admit();
    if (admissionVerdict.kind !== "ok") {
      return this.#createOccurrenceAdmissionError(message, ownerId, admissionVerdict);
    }
    const pasteText = terminalPasteText(message.data);
    const promptText = promptTextBeforeTrailingEnter(message.data);
    const keyBatches = pasteText === undefined && promptText === undefined ? daemonKeyBatchesForTerminalData(message.data) : [];
    if (keyBatches === undefined) {
      return createError(message.requestId, "validation-failed", "Unsupported terminal key", "data");
    }
    const tracked = this.#watchOccurrencePrompt(message, ownerId, occurrence.paneId, prompt);
    const startWatch = tracked?.watch;
    const confirmed: ConfirmedPromptWrite | undefined = tracked ?? (prompt.sequence === undefined
      ? undefined
      : { sequence: prompt.sequence, paneId: occurrence.paneId, leaseKey: key });
    try {
      const baseline = startWatch !== undefined && promptText !== undefined && !isSlashPrompt(promptText)
        ? await this.#readPromptBaseline(message, occurrence.paneId, promptText, prompt)
        : undefined;
      const observation = promptText === undefined ? undefined : promptTextObservation({ nodeId: message.nodeId, prompt: promptText }, occurrence.paneId, baseline?.count);
      // A fresh agent can finish before its working state reaches the feed.
      const text: PromptTextObservation | undefined = observation && { ...observation, requireSubmitted: true };
      const { typed, typedText, onNotTyped } = this.#nameStartSender(message, key.sessionId, promptText, origin, prompt.sender);
      startWatch?.markWriteIssued();
      const writeFailure = await this.#writeOccurrenceData(
        typed,
        ownerId,
        occurrence.paneId,
        admissionValidator,
        keyBatches,
        pasteText,
        this.#occurrenceLateAccept(message, confirmed, tracked === undefined ? undefined : prompt.onLatePromptSettled),
        prompt.onPromptWriteIssued,
        onNotTyped,
      );
      if (writeFailure !== undefined) {
        return writeFailure;
      }
      if (confirmed !== undefined) {
        this.#supersedePredecessors(confirmed);
      }
      return await this.#answerOccurrenceWrite(typed, occurrence.paneId, admissionValidator, prompt, { startWatch, text, promptText: typedText, baselineNote: baseline?.note });
    } finally {
      this.#stopPromptWatch(startWatch);
    }
  }

  /** Adds the sender line to a start's prompt. With no session yet, its record stands under the start itself. */
  #nameStartSender(message: OccurrenceKeysMessage, startKey: string, promptText: string | undefined, origin: InputOrigin, sender: PromptSender | undefined):
    Readonly<{ typed: OccurrenceKeysMessage; typedText: string | undefined; onNotTyped: () => void }> {
    const claim = promptText === undefined || sender === undefined ? undefined
      : this.#claimDelivery({ ...message, sessionId: startKey, prompt: promptText }, origin, sender);
    if (promptText === undefined || typeof claim !== "object") return { typed: message, typedText: promptText, onNotTyped: () => undefined };
    const typedText = prependPromptSenderLine(promptText, claim.sender, claim.deliveryId, claim.notice);
    return { typed: { ...message, data: `${typedText}\r` }, typedText, onNotTyped: () => { this.#endClaim(claim.deliveryId, false, false); } };
  }

  /** Answers keys that were written: keys.accepted, or the delivered stage of a watched prompt. */
  async #answerOccurrenceWrite(
    message: OccurrenceKeysMessage,
    paneId: string,
    admissionValidator: InputAdmissionValidator,
    prompt: OccurrencePromptContext,
    watched: Readonly<{
      startWatch: PromptStartWatch | undefined;
      text: PromptTextObservation | undefined;
      promptText: string | undefined;
      baselineNote: string | undefined;
    }>,
  ): Promise<ServerMessage> {
    const { startWatch, text, promptText, baselineNote } = watched;
    // A first brief's start is looked for while its box is still checked; a reply's only after.
    const startSeen = prompt.kickoff === true && startWatch !== undefined ? () => startWatch.started || text?.seen === true : undefined;
    const check = this.#occurrencePromptDeliveryNote(message, paneId, admissionValidator, startSeen);
    const acceptedMessage = (deliveryNote: string | undefined): KeysAcceptedMessage => keysAcceptedSchema.parse({
      type: "keys.accepted",
      requestId: message.requestId,
      nodeId: message.nodeId,
      occurrenceId: message.occurrenceId,
      ...(deliveryNote === undefined ? {} : { deliveryNote }),
    });
    if (startWatch === undefined || prompt.onPromptDelivered === undefined) {
      return acceptedMessage((await check).deliveryNote);
    }
    let deliveryNote: string | undefined;
    const delivered = check.then((checked): DeliveredPrompt => {
      deliveryNote = checked.deliveryNote;
      return { at: this.#now(), promptInComposer: checked.promptInComposer };
    });
    if (startSeen === undefined) {
      await delivered;
      prompt.onPromptDelivered(acceptedMessage(deliveryNote));
    }
    const stillHeld = (): Promise<boolean> => this.#inputStillHoldsPrompt(message.nodeId, paneId, promptText ?? "");
    const answer = await this.#settleOccurrencePrompt(message, startWatch, startSeen === undefined ? await delivered : delivered, text, baselineNote, stillHeld);
    if (startSeen !== undefined) prompt.onPromptDelivered(acceptedMessage(deliveryNote));
    return answer;
  }

  /**
   * The late reply that accepts a lost prompt write is a confirmation like any other: it
   * supersedes the prompts issued before it, and a watched prompt then reads pending.
   */
  #occurrenceLateAccept(
    message: OccurrenceKeysMessage,
    confirmed: ConfirmedPromptWrite | undefined,
    onLatePromptSettled: ((message: PromptPendingMessage) => void) | undefined,
  ): (() => void) | undefined {
    if (confirmed === undefined) {
      return undefined;
    }
    const writeIssuedAt = this.#now();
    return () => {
      this.#supersedePredecessors(confirmed);
      onLatePromptSettled?.(promptPendingSchema.parse({
        type: "prompt.pending",
        requestId: message.requestId,
        nodeId: message.nodeId,
        occurrenceId: message.occurrenceId,
        epoch: message.epoch,
        waitedMs: Math.max(0, Math.round(this.#now() - writeIssuedAt)),
        deliveryNote: "delivery confirmed after the initial unconfirmed result; start not observed",
      }));
    };
  }

  async #writeOccurrenceData(
    message: OccurrenceKeysMessage,
    ownerId: string,
    paneId: string,
    admissionValidator: InputAdmissionValidator,
    keyBatches: readonly (readonly string[])[],
    pasteText: string | undefined,
    onLateAccepted: (() => void) | undefined,
    onPromptWriteIssued: (() => void) | undefined,
    onNotTyped: () => void,
  ): Promise<ServerMessage | undefined> {
    let writtenBatches = 0;
    try {
      if (pasteText !== undefined) {
        await this.#port.sendText(message.nodeId, paneId, pasteText, admissionValidator);
        return undefined;
      }
      const promptText = promptTextBeforeTrailingEnter(message.data);
      onPromptWriteIssued?.();
      if (promptText !== undefined) {
        await this.#port.submitPrompt(message.nodeId, paneId, promptText, admissionValidator, onLateAccepted, undefined, { requestId: message.requestId });
        return undefined;
      }
      for (const keyBatch of keyBatches) {
        await this.#port.sendKeys(message.nodeId, paneId, keyBatch, admissionValidator);
        writtenBatches += 1;
      }
      return undefined;
    } catch (failure: unknown) {
      const rejectedAdmission = admissionVerdictFromFailure(failure);
      if (rejectedAdmission !== undefined || provesNothingTyped(failure)) onNotTyped();
      if (rejectedAdmission !== undefined) {
        return withPartialDelivery(
          this.#createOccurrenceAdmissionError(message, ownerId, rejectedAdmission),
          writtenBatches,
          keyBatches.length,
        );
      }
      return withInputLine(createError(
        message.requestId,
        routerCodeFromFailure(failure) ?? "internal",
        `Failed to deliver occurrence keys to pane ${paneId}: ${describeFailure(failure)}`,
      ), failure);
    }
  }

  /**
   * Empty when the submission was confirmed or needs no confirmation; otherwise why it was skipped,
   * and promptInComposer only when a readable input box showed whether it still held the prompt.
   */
  async #occurrencePromptDeliveryNote(
    message: OccurrenceKeysMessage,
    paneId: string,
    admissionValidator: InputAdmissionValidator,
    startSeen: (() => boolean) | undefined,
  ): Promise<{ deliveryNote?: string; promptInComposer?: boolean }> {
    const promptText = promptTextBeforeTrailingEnter(message.data);
    if (promptText === undefined || isSlashPrompt(promptText)) {
      return {};
    }
    try {
      const confirmationAdmission = admissionValidator.admit();
      if (confirmationAdmission.kind !== "ok") {
        throw Object.assign(new Error("prompt confirmation admission refused"), {
          admissionVerdict: confirmationAdmission,
        });
      }
      await this.#confirmOccurrencePromptSubmission(message, paneId, promptText, admissionValidator, startSeen);
      return {};
    } catch (failure: unknown) {
      const deliveryNote = `Prompt accepted; submission confirmation was skipped: ${describeFailure(failure)}`;
      if (failure instanceof PromptHeldInComposerError) return { deliveryNote, promptInComposer: true };
      return failure instanceof PromptLeftComposerError ? { deliveryNote, promptInComposer: false } : { deliveryNote };
    }
  }

  /**
   * Watches the starting agent's terminal from before the write when the keys are a whole prompt
   * and the caller listens for the delivered stage; otherwise the keys settle on keys.accepted.
   */
  #watchOccurrencePrompt(
    message: OccurrenceKeysMessage,
    ownerId: string,
    paneId: string,
    prompt: OccurrencePromptContext,
  ): TrackedPromptWatch | undefined {
    if (
      promptTextBeforeTrailingEnter(message.data) === undefined
      || prompt.onPromptDelivered === undefined
      || prompt.sequence === undefined
    ) {
      return undefined;
    }
    const watch = new PromptStartWatch();
    const stopFeed = this.#activity?.watchAgent(message.nodeId, message.agentId, watch.observe);
    return this.#trackPromptWatch(watch, {
      leaseKey: occurrenceLeaseKey(message.nodeId, message.occurrenceId),
      ownerId,
      paneId,
      signal: prompt.signal,
      stopFeed,
    }, prompt.sequence);
  }

  /** Waits out the rest of the bounded wait, or less when the watch sees a start or is cancelled. */
  async #settleOccurrencePrompt(
    message: OccurrenceKeysMessage,
    watch: PromptStartWatch,
    delivered: DeliveredPrompt | Promise<DeliveredPrompt>,
    text: PromptTextObservation | undefined,
    baselineNote: string | undefined,
    stillHeld: () => Promise<boolean>,
  ): Promise<PromptAcceptedMessage | PromptPendingMessage> {
    const deadline = delivered instanceof Promise
      ? delivered.then(({ at }) => at + this.#deliveryTimeoutMs)
      : delivered.at + this.#deliveryTimeoutMs;
    const outcome = await this.#awaitPromptStart(watch, deadline, text);
    const address = {
      requestId: message.requestId,
      nodeId: message.nodeId,
      occurrenceId: message.occurrenceId,
      epoch: message.epoch,
    };
    if (outcome.kind === "started") {
      return promptAcceptedSchema.parse({
        type: "prompt.accepted",
        ...address,
        startedBy: outcome.startedBy,
      });
    }
    const { at: deliveredAt, promptInComposer } = await delivered;
    // A held reading is from before the wait, so it stands only if the box still holds the brief.
    const composer = promptInComposer === true && !await stillHeld() ? undefined : promptInComposer;
    return promptPendingSchema.parse({
      type: "prompt.pending",
      ...address,
      waitedMs: Math.max(0, Math.round(this.#now() - deliveredAt)),
      ...(outcome.note === undefined && baselineNote === undefined ? {} : { deliveryNote: outcome.note ?? baselineNote }),
      ...(composer === undefined ? {} : { promptInComposer: composer }),
    });
  }

  async #inputStillHoldsPrompt(nodeId: string, paneId: string, promptText: string): Promise<boolean> {
    try {
      const inputText = paneInputText(await this.#observer.readRecent(nodeId, paneId, this.#observationLines));
      return inputText !== undefined && inputHoldsPrompt(inputText, promptText);
    } catch {
      return false;
    }
  }

  /**
   * A watch ends early when its connection closes, its lease is released or held by someone else,
   * or a later prompt is written to its pane or its lease key: after any of those, a change to
   * working is not evidence about this prompt. A same-owner transfer moves it to the new key.
   */
  #trackPromptWatch(watch: PromptStartWatch, tracking: PromptWatchTracking, sequence: number): TrackedPromptWatch {
    const onAbort = (): void => watch.cancel("the connection closed before a start was seen");
    tracking.signal?.addEventListener("abort", onAbort, { once: true });
    const tracked: TrackedPromptWatch = { ...tracking, watch, sequence, onAbort };
    this.#activeWatches.set(watch, tracked);
    if (tracking.signal?.aborted === true) {
      onAbort();
    }
    return tracked;
  }

  /** Taken synchronously where the handler receives a prompt, before any await, on every route. */
  #reservePromptSequence(): number {
    this.#promptSequence += 1;
    return this.#promptSequence;
  }

  /**
   * Runs once the daemon confirmed this prompt's write, on time or late: it ends every unsettled
   * watch issued before it on the same pane or lease key, and never a later one. A refused write
   * supersedes nothing.
   */
  #supersedePredecessors(confirmed: ConfirmedPromptWrite): void {
    for (const [otherWatch, other] of this.#activeWatches) {
      const samePane = other.paneId === confirmed.paneId && other.leaseKey.nodeId === confirmed.leaseKey.nodeId;
      const sameAgent = samePane || sameLeaseKey(other.leaseKey, confirmed.leaseKey);
      if (other.sequence < confirmed.sequence && sameAgent) {
        otherWatch.cancel("a later prompt was written to this agent before this one was seen starting");
      }
    }
  }

  #stopPromptWatch(watch: PromptStartWatch | undefined): void {
    const tracking = watch === undefined ? undefined : this.#activeWatches.get(watch);
    if (watch === undefined || tracking === undefined) {
      return;
    }
    this.#activeWatches.delete(watch);
    tracking.signal?.removeEventListener("abort", tracking.onAbort);
    tracking.stopFeed?.();
  }

  #applyLeaseEventToWatches(event: LeaseTransitionEvent): void {
    for (const [watch, tracking] of this.#activeWatches) {
      const effect = leaseEventEffect(event, tracking);
      if (effect === "cancel") {
        watch.cancel("the lease moved before a start was seen");
      } else if (effect === "follow" && event.kind === "transferred") {
        tracking.leaseKey = { ...event.toKey };
      }
    }
  }

  async #confirmOccurrencePromptSubmission(
    message: OccurrenceKeysMessage,
    paneId: string,
    promptText: string,
    admissionValidator: InputAdmissionValidator,
    startSeen: (() => boolean) | undefined,
  ): Promise<void> {
    const kickoff = startSeen !== undefined;
    let deadline = this.#now() + confirmationWindowMs(kickoff, this.#deliveryTimeoutMs);
    let nudgeSent = false;
    while (this.#now() < deadline && startSeen?.() !== true) {
      if (!this.#mayStillConfirm(message, paneId, admissionValidator)) return;
      const observingAfterNudge = nudgeSent;
      const paneText = await this.#observer.readRecent(
        message.nodeId,
        paneId,
        this.#observationLines,
      );
      if (!this.#mayStillConfirm(message, paneId, admissionValidator)) return;
      const reading = composerReading(paneInputText(paneText), promptText, nudgeSent, deadline - this.#now() > OCCURRENCE_PROMPT_CONFIRMATION_INTERVAL_MS, kickoff);
      if (reading === "wait") {
        await this.#waitFor(OCCURRENCE_PROMPT_CONFIRMATION_INTERVAL_MS);
        continue;
      }
      if (reading !== "holds") throw unseenPromptFailure(reading);
      if (!nudgeSent) {
        if (!await this.#pressEnterUnlessStarted(message.nodeId, paneId, admissionValidator, startSeen)) return;
        nudgeSent = true;
        // The Enter is a write, so it gets the time a write gets to show its effect.
        deadline = Math.min(deadline, this.#now() + this.#deliveryTimeoutMs);
      }
      const remainingMs = deadline - this.#now();
      if (remainingMs <= OCCURRENCE_PROMPT_CONFIRMATION_INTERVAL_MS) {
        if (observingAfterNudge) {
          throw new PromptHeldInComposerError("delivery-unconfirmed: prompt remained in the active input box after confirmation");
        }
        return;
      }
      await this.#waitFor(OCCURRENCE_PROMPT_CONFIRMATION_INTERVAL_MS);
    }
  }

  /** A port may wait before it sends, so its own admission question also asks whether a start was seen. */
  async #pressEnterUnlessStarted(nodeId: string, paneId: string, admissionValidator: InputAdmissionValidator, startSeen: (() => boolean) | undefined): Promise<boolean> {
    if (startSeen?.() === true) return false;
    let started = false;
    const admit = (): InputAdmissionVerdict => {
      if (startSeen?.() !== true) return admissionValidator.admit();
      started = true;
      return { kind: "no-lease" };
    };
    try {
      await this.#port.sendKeys(nodeId, paneId, ["enter"], { ...admissionValidator, admit });
    } catch (failure: unknown) {
      if (!started) throw failure;
    }
    return !started;
  }

  /** Asked on both sides of a box read, since the occurrence or its admission can change during it. */
  #mayStillConfirm(message: OccurrenceKeysMessage, paneId: string, admissionValidator: InputAdmissionValidator): boolean {
    const currentOccurrence = this.#occurrenceLocator?.locateOccurrence(message.nodeId, message.occurrenceId);
    return canConfirmOccurrencePrompt(currentOccurrence, message, paneId) && admissionValidator.admit().kind === "ok";
  }

  #createOccurrenceAdmissionError(
    message: OccurrenceKeysMessage,
    ownerId: string,
    verdict: Exclude<InputAdmissionVerdict, { readonly kind: "ok" }>,
  ): ErrorMessage {
    if (verdict.kind === "input-unconfirmed") return createError(message.requestId, admissionErrorCode(verdict), INPUT_UNCONFIRMED_TEXT);
    if (verdict.kind === "unauthorized") return createError(message.requestId, "unauthorized", "Operator sign-in required");
    if (verdict.kind === "stale-owner") {
      return createError(
        message.requestId,
        "stale-owner",
        `Input epoch ${message.epoch} is stale for occurrence ${message.occurrenceId} on node ${message.nodeId}; current owner is ${verdict.ownerId} and current epoch is ${String(verdict.epoch)}`,
      );
    }
    if (verdict.kind === "no-lease") {
      return createError(
        message.requestId,
        "no-lease",
        `Owner ${ownerId} does not hold an input lease for occurrence ${message.occurrenceId} on node ${message.nodeId}`,
      );
    }
    if (verdict.kind === "operator-session-required") {
      return createError(
        message.requestId,
        "operator-session-required",
        `Agent ${message.agentId} on node ${message.nodeId} has an unknown input state, so only the operator's own session may type into it`,
      );
    }
    return createError(
      message.requestId,
      "not-found",
      `Occurrence ${message.occurrenceId} on node ${message.nodeId} is no longer attached to its pane`,
    );
  }

  #authorizeSessionInput(message: SessionInputMessage | SessionPromptMessage, ownerId: string,
    current: (() => boolean) | undefined): ErrorMessage | undefined {
    if (current?.() === false) return createError(message.requestId, "unauthorized", "Operator sign-in required");
    const key: LeaseKey = { nodeId: message.nodeId, sessionId: message.sessionId };
    const authorization = this.#leases.authorizeInput(key, ownerId, message.epoch);
    if (!authorization.ok) {
      const authorizationMessage = authorization.reason === "stale-owner"
        ? `Input epoch ${message.epoch} is stale for session ${message.sessionId} on node ${message.nodeId}; current epoch is ${String(authorization.epoch)}`
        : `Owner ${ownerId} does not hold an input lease for session ${message.sessionId} on node ${message.nodeId}`;
      return createError(message.requestId, authorization.reason, authorizationMessage);
    }
    return undefined;
  }

  async #handleValidatedMessage(
    message: SessionInputMessage | SessionPromptMessage,
    ownerId: string,
    deliveryText: string,
    prompt: SessionPromptContext,
    origin: InputOrigin,
  ): Promise<ServerMessage> {
    const unauthorized = this.#authorizeSessionInput(message, ownerId, prompt.current);
    if (unauthorized !== undefined) return unauthorized;

    if (!this.#connectionReady(message.nodeId, message.type === "session.prompt")) {
      // A live control leg can precede its roster and fence acknowledgement, so it cannot route a prompt yet.
      const reconnected = message.type === "session.prompt"
        && await this.#waitForReconnect(message.nodeId, prompt.reconnectDeadline, prompt.signal);
      if (!reconnected) {
        return createError(message.requestId, "machine-not-connected", `Machine ${message.nodeId} has no connector control leg`);
      }
    }
    const noLongerAuthorized = this.#authorizeSessionInput(message, ownerId, prompt.current);
    if (noLongerAuthorized !== undefined) return noLongerAuthorized;

    message = this.#promptAfterReconnect(message, prompt.sender);
    const session = this.#locateSessionPane(message.nodeId, message.sessionId, message.occurrenceId);
    if (session === undefined) {
      return sessionPaneNotFound(message);
    }

    const keystroke = isTerminalKeystroke(message);
    // An image-only prompt has no text of the operator's to find in the pane.
    const observesText = !keystroke && normalizePaneText(deliveryText).length > 0;
    const baseline = observesText
      ? await this.#readSessionBaseline(message, session.paneId, deliveryText, origin, prompt)
      : undefined;
    const baselineResult = baseline?.count;
    if (baselineResult !== undefined && typeof baselineResult !== "number") {
      return baselineResult;
    }

    const admission: InputAdmission = {
      nodeId: message.nodeId,
      sessionId: message.sessionId,
      paneId: session.paneId,
      ...(message.occurrenceId === undefined ? {} : { occurrenceId: message.occurrenceId }),
      ownerId,
      epoch: message.epoch,
      origin,
      ...(prompt.sender === undefined ? {} : { sender: prompt.sender }),
    };
    const admit = () => {
      const verdict = this.#validateAdmission(admission, false, prompt.current);
      if (verdict.kind === "input-unconfirmed") prompt.onInputUnconfirmed?.();
      return verdict;
    };
    const admissionVerdict = admit();
    if (admissionVerdict.kind !== "ok") {
      return createAdmissionError(message.requestId, admission, admissionVerdict);
    }
    const admissionValidator = this.#sessionPromptAdmission(admission, prompt, admit);
    if (message.type === "session.prompt") {
      return await this.#deliverPrompt(message, admission, admissionValidator, baselineResult, prompt, session.occurrenceId, baseline?.note);
    }
    const untyped = await this.#typeSessionInput(message, admission, admissionValidator);
    if (untyped !== undefined) return untyped;

    this.#sessionInputWritten(message, session.occurrenceId);
    const observationResult = keystroke || await this.#confirmOrdinaryDelivery(
      message,
      session.paneId,
      baselineResult as number,
      deliveryText,
      "input",
    );
    if (observationResult !== true) {
      return observationResult;
    }

    const acceptedMessage: InputAcceptedMessage = inputAcceptedSchema.parse({
      type: "input.accepted",
      requestId: message.requestId,
      sessionId: message.sessionId,
      epoch: admission.epoch,
    });
    return acceptedMessage;
  }

  /** Types raw text; the reply names why it was not typed. */
  async #typeSessionInput(message: SessionInputMessage, admission: InputAdmission, admissionValidator: InputAdmissionValidator): Promise<ErrorMessage | undefined> {
    const { nodeId, paneId, origin } = admission;
    const occupied = await this.#refuseOccupiedLine(message, paneId, "input", origin !== "operator");
    if (occupied !== undefined) return occupied;
    try {
      await this.#port.sendText(nodeId, paneId, message.data, admissionValidator);
      return undefined;
    } catch (failure: unknown) {
      const rejectedAdmission = admissionVerdictFromFailure(failure);
      if (rejectedAdmission !== undefined) {
        return createAdmissionError(message.requestId, admission, rejectedAdmission);
      }
      return createError(
        message.requestId,
        routerCodeFromFailure(failure) ?? "internal",
        `Failed to deliver session input to pane ${paneId}: ${describeFailure(failure)}`,
      );
    }
  }

  #sessionInputWritten(message: SessionInputMessage, occurrenceId: string | undefined): void {
    if (occurrenceId !== undefined && (!isTerminalKeystroke(message) || message.data.includes("\r"))) {
      this.#onFollowUpWritten?.(message.nodeId, occurrenceId);
    }
  }

  #sessionPromptAdmission(admission: InputAdmission, prompt: SessionPromptContext, admit: InputAdmissionValidator["admit"]): InputAdmissionValidator {
    return {
      inputAdmission: admission,
      admit: () => {
        const verdict = admit();
        if (verdict.kind !== "ok") return verdict;
        if (prompt.canDispatch?.() !== false) return verdict;
        return { kind: isStrict(prompt.idleEmpty) ? "session-changed" : "operator-session-required" };
      },
      onWriteSent: prompt.onWriteSent,
      beforeDispatch: () => { prompt.beforeDispatch?.(); },
      ...(prompt.expectedTerminalId === undefined ? {} : { expectedTerminalId: prompt.expectedTerminalId }),
      ...(prompt.receiptOnly && prompt.signal !== undefined ? {
        dispatchSignal: prompt.signal,
        onLateNotTyped: () => { prompt.onPromptNotTyped?.(false); },
      } : {}),
    };
  }

  /** Claims the ID the agent's record will carry: the page's own for a prompt it sent, else one made here. */
  #claimDelivery(
    message: Pick<SessionPromptMessage, "requestId" | "nodeId" | "sessionId" | "prompt" | "expectsReply">,
    origin: InputOrigin | undefined,
    sender: PromptSender | undefined,
    lineFirst = false,
  ): ClaimedDelivery | "taken" | undefined {
    const effectiveSender: PromptSender | undefined = sender
      ?? (origin === "operator" ? { kind: "operator", via: "web" } : undefined);
    if (effectiveSender === undefined || this.#promptSender === undefined || (!lineFirst && isSlashPrompt(message.prompt))) {
      return undefined;
    }
    try {
      const deliveryId = isWebOperator(origin, effectiveSender) && PROMPT_SENDER_ID_PATTERN.test(message.requestId)
        ? message.requestId : this.#promptSender.mintDeliveryId();
      const claim = this.#promptSender.recordDelivery({ deliveryId, nodeId: message.nodeId, sessionId: message.sessionId, sender: effectiveSender,
        expectsReply: message.expectsReply,
        // Only a sender the host resolved: the fallback above knows no more than where the connection comes from.
        ...(sender?.kind === "operator" && sender.via === "web" ? { operatorText: message.prompt } : {}) });
      if (claim !== "recorded") return claim === "taken" ? claim : undefined;
      return { deliveryId, sender: effectiveSender, notice: this.#promptSender.toolsNotice?.(deliveryId) };
    } catch {
      // Best-effort sender recording: deliver the prompt unverified if the store fails.
      return undefined;
    }
  }

  /** Saves the images of the operator's own prompt from the page; images from asks, lanes and automations are never kept. */
  async #saveSentImages(
    { attachments }: SessionPromptMessage, origin: InputOrigin | undefined, { deliveryId, sender }: ClaimedDelivery,
  ): Promise<boolean> {
    if (attachments === undefined || !isWebOperator(origin, sender) || this.#sentImages === undefined) return false;
    const images = await this.#sentImages.save(deliveryId, attachments);
    if (this.#promptSender?.recordImages(deliveryId, images) === true) return true;
    this.#sentImages.discard(deliveryId);
    return false;
  }

  /** Frees the ID and its pictures unless the prompt may have been typed. */
  #endClaim(deliveryId: string, kept: boolean, imagesSaved: boolean): void {
    if (imagesSaved) this.#sentImages?.[kept ? "settle" : "discard"](deliveryId);
    if (kept) return;
    try {
      this.#promptSender?.deleteDelivery(deliveryId);
    } catch {
      // Best-effort cleanup; never replace the delivery failure.
    }
  }

  async #deliverPrompt(
    message: SessionPromptMessage,
    admission: InputAdmission,
    admissionValidator: InputAdmissionValidator,
    baselineCount: number | undefined,
    { sequence, onLatePromptSettled, onPromptDelivered, signal, onPromptWriteIssued, onPromptNotTyped, receiptOnly, kickoff, sender, idleEmpty, notice, respectDraft, atRest, onLineOccupied, senderLine, submissionProof, failedTurn, requireIdleComposer }: SessionPromptContext,
    occurrenceId: string | undefined,
    baselineNote?: string,
  ): Promise<ServerMessage> {
    const watch = new PromptStartWatch();
    const tracked = this.#trackPromptWatch(watch, {
      leaseKey: { nodeId: message.nodeId, sessionId: message.sessionId },
      ownerId: admission.ownerId,
      paneId: admission.paneId,
      signal,
      stopFeed: this.#watchPromptTarget(message, watch),
    }, sequence ?? this.#reservePromptSequence());
    const confirmWrite = () => {
      // A command starts no turn, so no follow-up moves and no earlier prompt's start is given up.
      if (idleEmpty !== undefined) return;
      if (occurrenceId !== undefined && kickoff !== true) this.#onFollowUpWritten?.(message.nodeId, occurrenceId, watch.started);
      this.#supersedePredecessors(tracked);
    };
    let imagesSaved = false;
    // Kept only once the port may have typed the prompt, so a send that broke off before that can be repeated.
    let claimKept = false;
    const claim = this.#claimDelivery(message, admission.origin, sender, senderLine !== undefined);
    try {
      // The first delivery of this ID decides, so a repeat never reads as a refusal of it.
      if (claim === "taken") return createError(message.requestId, "delivery-unconfirmed", "Message already sent");
      const typed = typedPrompt(message.prompt, claim, senderLine);
      if (typed === undefined) {
        onPromptNotTyped?.(false);
        return createError(message.requestId, "internal", "Prompt not typed: the sender could not be recorded");
      }
      if (claim !== undefined) imagesSaved = await this.#saveSentImages(message, admission.origin, claim);
      const occupied = await this.#refuseOccupiedLine(message, admission.paneId, "prompt", admission.origin !== "operator",
        { notice, idleEmpty, onLineOccupied, respectDraft, atRest });
      if (occupied !== undefined) return occupied;
      const writeIssuedAt = this.#now();
      watch.markWriteIssued();
      const askImages = message.attachments !== undefined && sender?.kind === "operator" && sender.via === "ask";
      const baseOptions = screenCheck(admission, message.requestId, idleEmpty, submissionProof, requireIdleComposer);
      const options = {
        ...baseOptions,
        ...(message.delivery === undefined ? {} : { delivery: message.delivery }),
        ...(askImages ? { requireImageSubmission: true } : {}),
        ...(failedTurn === undefined ? {} : { requireFailedTurn: failedTurn }),
        ...(respectDraft ? { respectDraft } : {}),
      };
      try {
        onPromptWriteIssued?.();
        claimKept = true;
        await this.#port.submitPrompt(
          message.nodeId,
          admission.paneId,
          typed,
          typeof claim !== "object" ? admissionValidator : { ...admissionValidator,
            // A refusal can arrive after the answer, so the row goes then too.
            onLateNotTyped: () => { this.#endClaim(claim.deliveryId, false, imagesSaved); admissionValidator.onLateNotTyped?.(); } },
          () => {
            confirmWrite();
            onLatePromptSettled?.(promptPendingSchema.parse({
              type: "prompt.pending",
              requestId: message.requestId,
              sessionId: message.sessionId,
              epoch: admission.epoch,
              waitedMs: Math.max(0, Math.round(this.#now() - writeIssuedAt)),
              deliveryNote: "delivery confirmed after the initial unconfirmed result; start not observed",
            }));
          },
          message.attachments,
          options,
        );
      } catch (failure: unknown) {
        if (releaseRefusedPrompt(failure, askImages, onPromptNotTyped)) claimKept = false;
        return withInputLine(sessionPromptFailure(message.requestId, admission, failure, isStrict(idleEmpty)), failure);
      }
      confirmWrite();
      const deliveredAt = this.#now();
      const receipt = promptDeliveredSchema.parse({
        type: "prompt.delivered",
        requestId: message.requestId,
        sessionId: message.sessionId,
        epoch: admission.epoch,
      });
      // Queued sends settle on the returned receipt; firing onPromptDelivered too would send it twice.
      if (message.delivery === "queue") return receipt;
      onPromptDelivered?.(receipt);
      if (receiptOnly) return receipt;
      const text = promptTextObservation(message, admission.paneId, baselineCount);
      const outcome = await this.#awaitPromptStart(
        watch,
        deliveredAt + this.#deliveryTimeoutMs,
        text === undefined ? undefined : { ...text, requireSubmitted: true },
      );
      if (outcome.kind === "started") {
        const acceptedMessage: PromptAcceptedMessage = promptAcceptedSchema.parse({
          type: "prompt.accepted",
          requestId: message.requestId,
          sessionId: message.sessionId,
          epoch: admission.epoch,
          startedBy: outcome.startedBy,
        });
        return acceptedMessage;
      }
      return promptPendingSchema.parse({
        type: "prompt.pending",
        requestId: message.requestId,
        sessionId: message.sessionId,
        epoch: admission.epoch,
        waitedMs: Math.max(0, Math.round(this.#now() - deliveredAt)),
        ...((outcome.note ?? baselineNote) === undefined ? {} : { deliveryNote: outcome.note ?? baselineNote }),
      });
    } finally {
      if (typeof claim === "object") this.#endClaim(claim.deliveryId, claimKept, imagesSaved);
      this.#stopPromptWatch(watch);
    }
  }

  /**
   * Started needs a change to working on the feed or the text in the pane; otherwise pending with the time waited. A slash
   * prompt is never matched by text: the agent can replace it. A promised deadline leaves the wait open until it is known, then wakes it.
   */
  async #awaitPromptStart(
    watch: PromptStartWatch,
    deadline: number | Promise<number>,
    text: PromptTextObservation | undefined,
  ): Promise<PromptStartOutcome> {
    let until = typeof deadline === "number" ? deadline : Number.POSITIVE_INFINITY;
    let moved = false;
    let wake = (): void => undefined;
    if (typeof deadline !== "number") {
      void deadline.then((known) => {
        until = known;
        moved = true;
        wake();
      });
    }
    const sleeper: Pick<PromptStartWatch, "onSettled"> = {
      onSettled: (resume) => {
        wake = resume;
        return watch.onSettled(resume);
      },
    };
    while (true) {
      // Reset here, with no read in flight: a failure while the brief was drawn says nothing about this wait.
      if (moved && text !== undefined) {
        text.active = true;
        text.pendingRead = undefined;
        delete text.note;
      }
      moved = false;
      const settledOutcome = watchOutcome(watch);
      if (settledOutcome !== undefined) {
        return settledOutcome;
      }
      const remainingMs = until - this.#now();
      if (remainingMs <= 0) {
        return pendingOutcome(text);
      }
      if (
        text?.active === true
        && await this.#promptTextSeen(text, Math.min(this.#pollIntervalMs, remainingMs))
        && watch.cancelNote === undefined
      ) {
        text.seen = true;
        return { kind: "started", startedBy: watch.started ? "working" : "text" };
      }
      if (watch.settled || moved) {
        continue;
      }
      const waitMs = Math.min(this.#pollIntervalMs, until - this.#now());
      if (waitMs <= 0) {
        return pendingOutcome(text);
      }
      await this.#waitFor(waitMs, sleeper);
    }
  }

  /** One bounded pane read; a failed read ends text observation and leaves its reason as the note. */
  async #promptTextSeen(text: PromptTextObservation, timeoutMs: number): Promise<boolean> {
    text.pendingRead ??= this.#startPaneRead(text.nodeId, text.paneId);
    try {
      const readResult = await this.#readRecentWithTimeout(text.pendingRead, timeoutMs);
      if (!readResult.timedOut) {
        text.pendingRead = undefined;
      }
      if (readResult.lateFailure) {
        text.active = false;
        text.note = `the pane read for prompt text failed after it timed out in pane ${text.paneId}`;
        return false;
      }
      const observed = readResult.text === undefined ? undefined
        : text.requireSubmitted === true ? submittedTranscript(readResult.text) : readResult.text;
      return observed !== undefined
        && countNonOverlappingOccurrences(normalizePaneText(observed), text.normalizedPrompt) > text.baselineCount;
    } catch (failure: unknown) {
      text.active = false;
      text.note = `the pane read for prompt text failed in pane ${text.paneId}: ${describeFailure(failure)}`;
      return false;
    }
  }

  async #waitForReconnect(nodeId: string, deadline: number, signal: AbortSignal | undefined): Promise<boolean> {
    const onReconnect = this.#onReconnect;
    if (onReconnect === undefined || signal?.aborted || this.#now() >= deadline) return false;
    await this.#waitFor(deadline - this.#now(), {
      onSettled: (wake) => {
        const stopListening = onReconnect(nodeId, () => {
          if (this.#connectionReady(nodeId, true)) wake();
        });
        signal?.addEventListener("abort", wake, { once: true });
        return () => {
          stopListening();
          signal?.removeEventListener("abort", wake);
        };
      },
    });
    return this.#connectionReady(nodeId, true) && this.#now() < deadline && signal?.aborted !== true;
  }

  #connectionReady(nodeId: string, requiresPromptReadiness: boolean): boolean {
    return this.#isConnectedFor?.(nodeId) !== false
      && (!requiresPromptReadiness || this.#isReadyForPrompt?.(nodeId) !== false);
  }

  /** Resolves after delayMs on the handler's timer, or as soon as the watch settles. */
  #waitFor(delayMs: number, watch?: Pick<PromptStartWatch, "onSettled">): Promise<void> {
    return new Promise<void>((resolve) => {
      const stopListening = watch?.onSettled(() => {
        stopListening?.();
        cancelTimer();
        resolve();
      });
      const cancelTimer = this.#timer(() => {
        stopListening?.();
        resolve();
      }, delayMs);
    });
  }

  async #readPromptBaseline(message: OccurrenceTarget, paneId: string, prompt: string,
    { kickoff, signal }: Readonly<{ kickoff?: boolean | undefined; signal: AbortSignal | undefined }>) {
    return this.#isFirstPrompt(message, kickoff)
      ? await this.#readFirstPromptBaseline(message, paneId, prompt, signal)
      : await this.#readOccurrenceBaseline(message, paneId, prompt);
  }

  /**
   * The spawn relay marks a lane's first brief; the setup check's frame has no mark, only its agent's reserved name.
   * Only a Claude or Codex screen can be recognised, so reading another kind's again would only delay it.
   */
  #isFirstPrompt(message: OccurrenceTarget, kickoff: boolean | undefined): boolean {
    if (message.occurrenceId === undefined) return false;
    const agent = this.#occurrenceLocator?.locateOccurrence(message.nodeId, message.occurrenceId);
    if (agent?.agentKind !== "claude" && agent?.agentKind !== "codex") return false;
    return kickoff === true || (agent.name !== undefined && isSetupCheckAgentName(agent.name));
  }

  /** A new agent may already read as running before it draws its box, leaving the text as its only proof. */
  async #readFirstPromptBaseline(target: OccurrenceTarget, paneId: string, prompt: string, signal: AbortSignal | undefined) {
    const deadline = this.#now() + this.#deliveryTimeoutMs;
    let read = await this.#readOccurrenceBaseline(target, paneId, prompt);
    while (read.count === undefined && read.menuOpen !== true && this.#now() < deadline && signal?.aborted !== true) {
      await this.#waitFor(Math.min(this.#pollIntervalMs, deadline - this.#now()));
      // Each read gets what is left of the wait, never a whole timeout of its own.
      read = await this.#readOccurrenceBaseline(target, paneId, prompt, Math.max(0, deadline - this.#now()));
    }
    return read;
  }

  async #readSessionBaseline(message: SessionInputMessage | SessionPromptMessage, paneId: string, deliveryText: string,
    origin: InputOrigin, context: SessionPromptContext): Promise<{ count: number | ErrorMessage | undefined; note?: string }> {
    // The connector's strict read is the only screen check a command takes; queued sends never wait on start.
    const { sender } = context;
    if (context.idleEmpty !== undefined) return { count: undefined };
    if (message.type !== "session.prompt") return { count: await this.#readOrdinaryBaseline(message, paneId, deliveryText, "input") };
    if (skipsQueueBaseline(message, origin, sender)) return { count: undefined };
    // A slash prompt is never matched by text, so only a send-at-once one reads the pane, for the menu check.
    const slash = isSlashPrompt(message.prompt);
    if (slash && !sendsAtOnce({ origin, occurrenceId: message.occurrenceId, sender })) return { count: undefined };
    const { menuOpen, read, ...baseline } = slash
      ? await this.#readOccurrenceBaseline(message, paneId, deliveryText)
      : await this.#readPromptBaseline(message, paneId, deliveryText, context);
    // A menu Herdr does not report as blocked would take the text as its answer, so these refuse at once.
    if (menuOpen === true && sendsAtOnce({ origin, occurrenceId: message.occurrenceId, sender })) {
      // Recent text can show a menu that the screen no longer does; waiting for the line would then never help.
      // Text in the line is checked before the menu: Claude's slash list shows both, and the operator can clear text.
      const inputLine = origin === "operator" ? await this.#heldInputLine(message) : undefined;
      if (inputLine === undefined && await this.occupiedLine(message, { atRest: context.atRest === true }) !== undefined) context.onLineOccupied?.();
      const why = inputLine === undefined ? "a menu is open on screen" : "Input line has text";
      return { count: Object.assign(createError(message.requestId, "operator-session-required",
        `Failed to deliver session prompt to pane ${paneId}: Prompt not typed on machine ${message.nodeId}: ${why}`),
        inputLine === undefined ? {} : { inputLine }) };
    }
    // An unread screen may hold a menu, and an ask's answer gets no later screen check.
    const agent = this.#occupantOf(message.nodeId, message.occurrenceId);
    if (sender?.via === "ask" && read !== true && agent !== undefined && agent.agentStatus !== "working") {
      return { count: createError(message.requestId, "operator-session-required",
        `Failed to deliver session prompt to pane ${paneId}: Prompt not typed on machine ${message.nodeId}: ${PANE_UNREAD_TEXT}`) };
    }
    return slash ? { count: undefined } : baseline;
  }

  async #readOrdinaryBaseline(
    message: SessionInputMessage | SessionPromptMessage,
    paneId: string,
    deliveryText: string,
    operationName: "input" | "prompt",
  ): Promise<number | ErrorMessage> {
    try {
      const baselineCount = await this.#readBaseline(message.nodeId, paneId, deliveryText);
      return baselineCount ?? createError(
        message.requestId,
        "delivery-unconfirmed",
        `Could not establish a pane baseline for session ${operationName} in pane ${paneId} within ${String(this.#deliveryTimeoutMs)}ms`,
      );
    } catch (failure: unknown) {
      return createError(
        message.requestId,
        routerCodeFromFailure(failure) ?? "internal",
        `Could not read the baseline for session ${operationName} in pane ${paneId}: ${describeFailure(failure)}`,
      );
    }
  }

  async #confirmOrdinaryDelivery(
    message: SessionInputMessage | SessionPromptMessage,
    paneId: string,
    baselineCount: number,
    deliveryText: string,
    operationName: "input" | "prompt",
  ): Promise<true | ErrorMessage> {
    try {
      const observed = await this.#observeDelivery(
        message.nodeId,
        paneId,
        baselineCount,
        deliveryText,
      );
      return observed
        ? true
        : createError(
          message.requestId,
          "delivery-unconfirmed",
          `Delivery of session ${operationName} to pane ${paneId} was not observed within ${String(this.#deliveryTimeoutMs)}ms`,
        );
    } catch (failure: unknown) {
      return createError(
        message.requestId,
        routerCodeFromFailure(failure) ?? "internal",
        `Could not observe session ${operationName} in pane ${paneId}: ${describeFailure(failure)}`,
      );
    }
  }

  #validateAdmission(admission: InputAdmission, effort: boolean, current: (() => boolean) | undefined): InputAdmissionVerdict {
    if (current?.() === false) return expiredCredential(admission.origin);
    const authorization = this.#leases.authorizeInput(
      { nodeId: admission.nodeId, sessionId: admission.sessionId },
      admission.ownerId,
      admission.epoch,
    );
    if (!authorization.ok) {
      if (authorization.reason === "no-lease") {
        return { kind: "no-lease" };
      }
      if (authorization.ownerId === undefined || authorization.epoch === undefined) {
        throw new Error("stale-owner authorization must include the current owner and epoch");
      }
      return {
        kind: "stale-owner",
        ownerId: authorization.ownerId,
        epoch: authorization.epoch,
      };
    }
    const currentSession = this.#locateSessionPane(admission.nodeId, admission.sessionId, admission.occurrenceId);
    if (currentSession === undefined) {
      return { kind: "not-found" };
    }
    if (currentSession.paneId !== admission.paneId) {
      return { kind: "moved", paneId: currentSession.paneId };
    }
    if (this.#questionNeedsOpen?.(admission.nodeId, admission.sessionId, currentSession.agentId) === true) {
      return { kind: "operator-session-required" };
    }
    const readInputState = this.#inputStateReader(admission.nodeId, admission.sessionId, currentSession.agentId);
    const unconfirmed = this.#unconfirmedInput(admission.origin, admission.nodeId, currentSession.agentId);
    if (unconfirmed !== undefined) return unconfirmed;
    if (effort) {
      const state = readInputState?.();
      return state === "waiting" || state === "running" ? { kind: "ok" } : { kind: "operator-session-required" };
    }
    // Immediate sends use their own screen checks after the confirmation guard.
    return !sendsAtOnce(admission) && refusesAutomation(admission.origin, readInputState)
      ? { kind: "operator-session-required" }
      : { kind: "ok" };
  }

  #unconfirmedInput(origin: InputOrigin | undefined, nodeId: string, agentId: string | undefined): Extract<InputAdmissionVerdict, { kind: "input-unconfirmed" }> | undefined {
    return origin !== "operator" && agentId !== undefined && this.#inputUnconfirmedForAgent?.(nodeId, agentId) === true
      ? { kind: "input-unconfirmed" } : undefined;
  }

  /** A named occurrence must still run this session; without one, the session must run in one pane only. */
  #locateSessionPane(
    nodeId: string,
    sessionId: string,
    occurrenceId: string | undefined,
  ): { paneId: string; agentId?: string; occurrenceId?: string } | undefined {
    if (occurrenceId === undefined) {
      return this.#locator.locate(nodeId, sessionId);
    }
    const occurrence = this.#occurrenceLocator?.locateOccurrence(nodeId, occurrenceId);
    return occurrence?.sessionId === sessionId
      ? { paneId: occurrence.paneId, agentId: occurrence.agentId, occurrenceId }
      : undefined;
  }

  /**
   * A reconnect gives every lane a new occurrence, so a prompt that names the old one follows it.
   * An ask answer does not: it belongs to the exact occurrence that asked.
   */
  #promptAfterReconnect(
    message: SessionInputMessage | SessionPromptMessage, sender: PromptSender | undefined,
  ): SessionInputMessage | SessionPromptMessage {
    const { nodeId, sessionId, occurrenceId } = message;
    if (message.type !== "session.prompt" || message.sessionCommand === true || occurrenceId === undefined || sender?.via === "ask"
      || this.#locateSessionPane(nodeId, sessionId, occurrenceId) !== undefined) return message;
    const current = this.#occurrenceLocator?.occurrenceAfterReconnect?.(nodeId, occurrenceId);
    return current !== undefined && this.#locator.locate(nodeId, sessionId)?.occurrenceId === current
      ? { ...message, occurrenceId: current } : message;
  }

  #inputStateReader(
    nodeId: string,
    sessionId: string,
    agentId: string | undefined,
  ): (() => AgentStateMessage["state"] | undefined) | undefined {
    const agentState = this.#inputStateForAgent;
    if (agentId !== undefined && agentState !== undefined) {
      return () => agentState(nodeId, agentId);
    }
    const sessionState = this.#inputStateFor;
    return sessionState && (() => sessionState(nodeId, sessionId));
  }

  #watchPromptTarget(message: SessionPromptMessage, watch: PromptStartWatch): (() => void) | undefined {
    const occurrence = message.occurrenceId === undefined
      ? undefined
      : {
          occurrenceId: message.occurrenceId,
          onDeparted: () => watch.cancel("the agent's pane closed before a start was seen"),
        };
    return this.#activity?.watchSession(message.nodeId, message.sessionId, watch.observe, occurrence);
  }

  async #readOccurrenceBaseline({ nodeId, occurrenceId }: OccurrenceTarget, paneId: string, prompt: string, timeoutMs = this.#deliveryTimeoutMs): Promise<{ count: number | undefined; note?: string; menuOpen?: true; read?: true }> {
    let read = false;
    try {
      let menuOpen = false;
      const claudePane = this.#occupantOf(nodeId, occurrenceId)?.agentKind === "claude";
      const count = await this.#readBaseline(nodeId, paneId, prompt, true, (screen) => { read = true; menuOpen = readComposer(screen, claudePane) === "menu"; }, timeoutMs);
      const menu = { ...(menuOpen ? { menuOpen: true as const } : {}), ...(read ? { read: true as const } : {}) };
      return count === undefined ? { count, note: `could not establish a prompt text baseline in pane ${paneId}`, ...menu } : { count, ...menu };
    } catch (failure: unknown) {
      // A missing baseline disables text confirmation, while working evidence can still settle the write.
      return { count: undefined, note: `the prompt text baseline read failed in pane ${paneId}: ${describeFailure(failure)}` };
    }
  }

  async #readBaseline(
    nodeId: string,
    paneId: string,
    deliveryText: string,
    requireSubmitted = false,
    onScreen?: (screen: string) => void,
    timeoutMs = this.#deliveryTimeoutMs,
  ): Promise<number | undefined> {
    const baselineRead = this.#startPaneRead(nodeId, paneId);
    const baselineResult = await this.#readRecentWithTimeout(
      baselineRead,
      timeoutMs,
    );
    if (
      baselineResult.lateFailure ||
      baselineResult.timedOut ||
      baselineResult.text === undefined
    ) {
      return undefined;
    }
    onScreen?.(baselineResult.text);
    const observed = requireSubmitted ? submittedTranscript(baselineResult.text) : baselineResult.text;
    return observed === undefined ? undefined : countNonOverlappingOccurrences(
      normalizePaneText(observed),
      normalizePaneText(deliveryText),
    );
  }

  async #observeDelivery(
    nodeId: string,
    paneId: string,
    baselineCount: number,
    deliveryText: string,
  ): Promise<boolean> {
    const normalizedDeliveryText = normalizePaneText(deliveryText);
    if (normalizedDeliveryText.length === 0) {
      return false;
    }
    const deadline = this.#now() + this.#deliveryTimeoutMs;
    let pendingRead: PendingPaneRead | undefined;
    while (true) {
      const remainingMs = deadline - this.#now();
      if (remainingMs <= 0) {
        return false;
      }
      pendingRead ??= this.#startPaneRead(nodeId, paneId);
      const readResult = await this.#readRecentWithTimeout(
        pendingRead,
        Math.min(this.#pollIntervalMs, remainingMs),
      );
      if (readResult.lateFailure) {
        return false;
      }
      if (!readResult.timedOut) {
        pendingRead = undefined;
      }
      const postCount = readResult.text === undefined
        ? undefined
        : countNonOverlappingOccurrences(
            normalizePaneText(readResult.text),
            normalizedDeliveryText,
          );
      if (postCount !== undefined && postCount > baselineCount) {
        return true;
      }
      const waitMs = Math.min(this.#pollIntervalMs, deadline - this.#now());
      if (waitMs <= 0) {
        return false;
      }
      await this.#waitFor(waitMs);
    }
  }

  #startPaneRead(nodeId: string, paneId: string): PendingPaneRead {
    const outcome = Promise.resolve()
      .then(() => this.#observer.readRecent(nodeId, paneId, this.#observationLines))
      .then(
        (text): PaneReadOutcome => ({ kind: "fulfilled", text }),
        (failure: unknown): PaneReadOutcome => ({ kind: "rejected", failure }),
      );
    return { outcome, timedOut: false };
  }

  /** A late rejection after the timeout is reported as an unconfirmed delivery. */
  async #readRecentWithTimeout(
    pendingRead: PendingPaneRead,
    timeoutMs: number,
  ): Promise<TimedPaneReadResult> {
    return await new Promise<TimedPaneReadResult>((resolve, reject) => {
      let settled = false;
      const cancelTimeout = this.#timer(() => {
        if (settled) {
          return;
        }
        settled = true;
        pendingRead.timedOut = true;
        resolve({ text: undefined, timedOut: true, lateFailure: false });
      }, timeoutMs);
      void pendingRead.outcome.then((outcome) => {
          if (settled) {
            return;
          }
          settled = true;
          cancelTimeout();
          if (outcome.kind === "rejected") {
            if (pendingRead.timedOut) {
              resolve({ text: undefined, timedOut: false, lateFailure: true });
              return;
            }
            reject(
              outcome.failure instanceof Error
                ? outcome.failure
                : new Error(describeFailure(outcome.failure)),
            );
          } else {
            resolve({ text: outcome.text, timedOut: false, lateFailure: false });
          }
        });
    });
  }
}

function promptTextBeforeTrailingEnter(data: string): string | undefined {
  return data.endsWith("\r") && data.length > 1 && !data.includes(ANSI_ESCAPE_CHARACTER) ? data.slice(0, -1) : undefined;
}
