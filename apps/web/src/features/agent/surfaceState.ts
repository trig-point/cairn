import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { formatAsOf, formatQuietAge } from "../../shared/chromeFormat.ts";
import { formatEasternUntil } from "../../shared/easternTime.ts";
import type {
  AgentRow,
  DepartedAgent,
  DepartureReason,
  FeedState,
  FleetTransportState,
  QuietSecondsUnavailableReason,
} from "../../shared/fleet/model.js";
import { promptAttachmentProblemText, WRITES_LANDED_PHRASE, type EncodedPromptAttachment, type InputLineRows, type PromptDeliveryWay } from "@cairn/contract";
import type { AnswerRecord } from "../answer/index.ts";
import { ANSWER_ATTACHMENT_TEXT, FRAME_TOO_LARGE_TEXT } from "../send/index.ts";
import type { LeaseState } from "../lease/index.ts";
import { NOT_SENT_NOTICE } from "../keyboard/index.ts";

export type { AgentRow, MachineFeed } from "../../shared/fleet/model.js";

export function apiErrorRetryNotice(
  agent: Pick<AgentRow, "apiErrorRetry" | "feed" | "rosterPending">, machineWaiting: boolean | undefined,
  now = new Date(), hostTransportState: FleetTransportState = "live",
): string | undefined {
  const retry = agent.apiErrorRetry;
  if (hostTransportState !== "live" || agent.feed !== "live" || machineWaiting === true || agent.rosterPending === true || retry === undefined) return undefined;
  const stopped = "Stopped on an API error";
  const eastern = (at: string | undefined) => at !== undefined && Number.isFinite(Date.parse(at)) && Number.isFinite(now.getTime())
    ? formatEasternUntil(at, now) : undefined;
  switch (retry.kind) {
    case "waiting": {
      const time = eastern(retry.nextTryAt);
      return time === undefined ? stopped : `${stopped}, next try ${time}`;
    }
    case "continued": {
      const time = eastern(retry.continuedAt);
      return time === undefined ? undefined : `Continued after an API error, ${time}`;
    }
    case "not-curable": return retry.label;
    case "exhausted": return retry.reason === "tries-used" ? `${stopped}, no more tries` : stopped;
  }
}

export type KillState = "idle" | "confirming" | "ending" | "did-not-take" | "departed";

/** The browser receives question flags and an id; text and choices stay in the terminal. */
export interface AgentQuestion {
  id: string;
  /** The question has a text field, so composer text answers it rather than prompting. */
  acceptsText?: boolean;
  needsOpen?: boolean;
}

export interface RecentSend {
  id: string;
  requestId: string;
  kind: "input" | "prompt";
  nodeId: string;
  sessionId: string;
  text: string;
  sentAt: string;
  status: "sent" | "delivered" | "started" | "pending" | "seen" | "not-received" | "canceled" | "not-seen" | "unconfirmed" | "failed" | "unknown";
  inputLine?: InputLineRows;
  /** When the send became `seen`. */
  seenAt?: string;
  errorCode?: string;
  errorMessage?: string;
  attachmentCount?: number;
  unknownReason?: string;
  deliveryNote?: string;
  delivery?: PromptDeliveryWay;
  deliveryOutcome?: "held" | "unconfirmed";
  startedBy?: "working" | "text";
  waitedMs?: number;
}

export interface KillEvidence {
  // Absent while no wire field carries a start time, because a row nobody can fill says nothing.
  runtime?: string;
  lastOutputAge: string;
  parent: string;
  boundedWaitSeconds: number;
  // Present only on a retry, so the operator confirms a second kill with the first
  // attempt's outcome in view instead of hidden behind a dismissed report.
  previousAttempt?: string;
}

export interface SendDisabledReasonProps {
  feed: FeedState;
  leaseOwner: string | null;
  currentUser: string;
  leaseState?: LeaseState | undefined;
  departed?: DepartureReason | undefined;
  // A path the client cannot deliver on, which outranks a lease or a feed
  // because those clear on their own and this one waits on a build.
  unavailableReason?: string | undefined;
  /** False while the page is not connected, when input cannot take control. Omitted means true. */
  takeoverAvailable?: boolean | undefined;
}

export interface AnswerComposerState {
  readonly disabled: boolean;
  readonly notice: string | null;
  readonly detail?: string;
}

export interface AnswerComposerStateProps extends SendDisabledReasonProps {
  answerRecord?: AnswerRecord | undefined;
  pendingRequestId?: string | null | undefined;
  questionId?: string | undefined;
}

/** Only the live feed names a launch, and a kill request must name the launch it closes. */
const killUnavailableReason = "kill unavailable: no launch id for this row";

export type KillControlState = AnswerComposerState;

const departureReasonWording: Readonly<Record<DepartureReason, string>> = {
  "pane-closed": "pane closed",
  "snapshot-absent": "gone from the machine's snapshot",
};

export function departureReasonText(reason: DepartureReason): string {
  return departureReasonWording[reason];
}

/**
 * agent.gone is the feed-confirmed death the kill flow waits for, so a departure
 * settles every in-flight kill state, including a bounded wait that gave up.
 */
export function resolveKillState(
  killState: KillState,
  departure: DepartedAgent | null,
): KillState {
  return departure === null ? killState : "departed";
}

/** A string is the refusal to show; a request ID names the sent message, so its own refusal can bring it back. */
export type SendSubmissionResult = boolean | string | void | Readonly<{ requestId: string }>;

export function sendSubmissionSucceeded(result: SendSubmissionResult): boolean {
  return result !== false && typeof result !== "string";
}

export const ANSWER_PLACEHOLDER = "answer the question";
export const ANSWER_SUBMIT_LABEL = "Send answer";
export const QUESTION_CHANGED_NOTICE = "Question changed.";
export const NO_MACHINE_IMAGES_NOTICE = "This machine can't take images yet.";

// Copies of the host's lines for a person, owned by sidecar input/prompt-attachment-refusal.ts and
// PROMPT_GUARD_REFUSALS in input/remote-port.ts. Any other line is technical and stays off the box.
const HOST_REFUSAL_LINES: ReadonlySet<string> = new Set([
  NO_MACHINE_IMAGES_NOTICE,
  FRAME_TOO_LARGE_TEXT,
  "Images could not be saved on the machine.",
  "Image message was not sent.",
  "The machine refused the images.",
  "Images are still in the input line.",
  "Image submission proof unavailable",
  "a menu or question is open",
  "no ready Claude composer was recognised",
  "no ready composer was recognised",
  "Input line has text",
  "the pane could not be read",
  "the agent is waiting for interactive input",
  "this delivery way is not proven for this agent on this machine",
  "Gemini Queued Messages setting is not Queue or could not be read",
  ...(["count", "image-size", "total-size", "type"] as const).map(promptAttachmentProblemText),
]);

export type HeldSendOutcome =
  | Readonly<{ kind: "unlisted" }>
  | Readonly<{ kind: "waiting" }>
  | Readonly<{ kind: "refused"; notice: string; inputLine?: InputLineRows }>
  | Readonly<{ kind: "settled"; notice?: string }>;

/**
 * Only a failed record confirms nothing was typed; any other outcome discards the draft. An
 * unconfirmed one keeps its line, such as a prompt still in the agent's input box.
 */
export function heldSendOutcome(send: RecentSend | undefined): HeldSendOutcome {
  if (send === undefined) {
    return { kind: "unlisted" };
  }
  if (send.status === "sent") {
    return { kind: "waiting" };
  }
  if (send.status === "failed") {
    // The host appends this when a later key write of one long message was refused.
    if (send.errorMessage?.includes(WRITES_LANDED_PHRASE) === true) {
      return { kind: "settled" };
    }
    const line = send.errorMessage?.split(": ").at(-1);
    return { kind: "refused", notice: line !== undefined && HOST_REFUSAL_LINES.has(line) ? line : NOT_SENT_NOTICE,
      ...(send.inputLine === undefined ? {} : { inputLine: send.inputLine }) };
  }
  if (send.status === "not-seen" && send.deliveryNote === "Prompt not sent") {
    return { kind: "refused", notice: NOT_SENT_NOTICE };
  }
  return send.status === "unconfirmed" && send.deliveryOutcome !== "held" && send.deliveryNote !== undefined
    ? { kind: "settled", notice: send.deliveryNote }
    : { kind: "settled" };
}

/** Where composer text goes now: the open question's text field, or out as a prompt. */
export function composerRouteFor(question: AgentQuestion | null): string {
  return question?.acceptsText === true ? `answer:${question.id}` : "prompt";
}

/** A draft last edited for one route never goes out on another. */
export function draftRouteChanged(draftRoute: string | null, currentRoute: string): boolean {
  return draftRoute !== null && draftRoute !== currentRoute;
}

export type PromptSubmit = (
  prompt: string,
  attachments?: readonly EncodedPromptAttachment[],
  delivery?: PromptDeliveryWay,
) => SendSubmissionResult;

/** Composer text answers a question that has a text field; anything else goes out as a prompt. */
export function composerSubmitFor(
  question: AgentQuestion | null,
  onAnswer: ((questionId: string, answer: string, freeText?: boolean) => string | null | void) | undefined,
  onSendPrompt: PromptSubmit | undefined,
): PromptSubmit | undefined {
  if (question?.needsOpen === true) {
    return () => false;
  }
  if (question?.acceptsText !== true) {
    return onSendPrompt;
  }
  // A string result reads as a refusal notice to the composer, so the request id becomes true.
  return (text, attachments) => attachments === undefined
    ? typeof onAnswer?.(question.id, text, true) === "string"
    : ANSWER_ATTACHMENT_TEXT;
}

/**
 * takeover: the connection's sidecar moves the agent to this tab with the operator's own input
 * (protocol 31), so that input needs no hold. Everything else needs one.
 */
export function canSendToAgent(feedState: FeedState, leaseState: LeaseState, takeover = false): boolean {
  return feedState === "live" && (takeover || leaseState.kind === "yours");
}

export interface PromptComposerState {
  readonly inputDisabled: boolean;
  readonly buttonDisabled: boolean;
}

function currentUserHoldsPane(props: SendDisabledReasonProps): boolean {
  return props.leaseState?.kind === "yours"
    || (props.leaseState === undefined && props.leaseOwner === props.currentUser);
}

/** A tab waiting on its reconnect may be handed control back, so it takes nothing until then. */
function waitingOnReconnect(props: SendDisabledReasonProps): boolean {
  return props.feed !== "live" || props.leaseState?.resumePending === true;
}

/** Typing takes control, so the keyboard is off only while nothing typed could be sent. */
export function keyboardDisabledHint(props: SendDisabledReasonProps): string | null {
  if (props.unavailableReason !== undefined) {
    return props.unavailableReason;
  }
  if (waitingOnReconnect(props)) return "Keyboard disconnected";
  return props.takeoverAvailable === false && !currentUserHoldsPane(props) ? "Keyboard unavailable." : null;
}

/** Why sending from a tab that does not hold the agent cannot take control right now. */
function takeControlDisabledReason(props: SendDisabledReasonProps): string | null {
  if (props.unavailableReason !== undefined) {
    return props.unavailableReason;
  }
  if (props.departed !== undefined) {
    return departureReasonText(props.departed);
  }
  if (props.feed !== "live") {
    return `feed ${props.feed}`;
  }
  if (props.leaseState?.kind === "release-pending") return "input unavailable";
  return props.leaseState?.resumePending === true ? "reconnecting" : null;
}

export function promptComposerState(props: SendDisabledReasonProps): PromptComposerState {
  const disabledReason = promptComposerDisabledReason(props);
  return {
    inputDisabled: disabledReason !== null,
    buttonDisabled: disabledReason !== null,
  };
}

export function promptComposerDisabledReason(props: SendDisabledReasonProps): string | null {
  return currentUserHoldsPane(props) || props.takeoverAvailable === false
    ? sendDisabledReason(props)
    : takeControlDisabledReason(props);
}

export function heldLeaseReconnecting(leaseState: LeaseState | undefined): boolean {
  return leaseState?.resumePending === true && leaseState.kind === "lease-unknown" && leaseState.reason === "connection-lost";
}

/**
 * Whether the ownership controls may be offered at all. A key waiting on a reconnect offers
 * neither: a claim cannot reach a sidecar this tab is not connected to, and the acknowledgement
 * about to arrive says whether the lease was ever lost, so offering one would be the claim prompt
 * the owner must never see. The wait, not the kind, is what decides: a refreshed tab reads an
 * unheard key as unclaimed, and that one looks exactly like a key nobody owns.
 */
export function ownershipControlsAvailable(leaseState: LeaseState): boolean {
  return leaseState.resumePending !== true;
}

/** Applies a connection-wide wait to one key, for a screen that renders a single lease. */
export function withResumeSettling(leaseState: LeaseState, settling: boolean): LeaseState {
  return settling ? { ...leaseState, resumePending: true } : leaseState;
}

export function formatTerminalAge(
  quietSeconds: number | null,
  feedState: FeedState,
  asOf: string | null,
  quietSecondsUnavailableReason?: QuietSecondsUnavailableReason,
): string {
  if (feedState !== "live") {
    return formatAsOf(asOf);
  }
  if (quietSecondsUnavailableReason === "working") {
    return "";
  }
  return quietSeconds === null ? "idle time unavailable" : formatQuietAge(quietSeconds);
}

export function sendDisabledReason(
  props: SendDisabledReasonProps,
): string | null {
  if (props.unavailableReason !== undefined) {
    return props.unavailableReason;
  }

  if (props.departed !== undefined) {
    return departureReasonText(props.departed);
  }

  if (props.feed !== "live") return `feed ${props.feed}`;
  if (props.leaseState?.resumePending === true) return "reconnecting";
  return currentUserHoldsPane(props) ? null : "input unavailable";
}

function answerRecordState(record: AnswerRecord): AnswerComposerState {
  switch (record.status) {
    case "sent":
      return { disabled: true, notice: "answer pending" };
    case "accepted":
      return { disabled: true, notice: "answer accepted" };
    case "partial":
      return {
        disabled: true,
        notice: "Check the pane before sending Enter",
        detail: "Enter not confirmed",
      };
    // The record outlives a question whose id never changed, so a disabled box would never recover.
    case "question-changed":
      return { disabled: false, notice: "question changed" };
    case "failed":
      return {
        disabled: false,
        notice: "answer failed",
        detail: record.errorMessage ?? "request failed",
      };
    case "unknown":
      return {
        disabled: true,
        notice: "answer outcome unknown",
        detail: record.unknownReason ?? "connection lost",
      };
  }
}

/** Like the prompt composer, a tab that does not hold the agent may answer where sending takes control. */
export function answerComposerState(props: AnswerComposerStateProps): AnswerComposerState {
  const sendProps: SendDisabledReasonProps = {
    feed: props.feed,
    leaseOwner: props.leaseOwner,
    currentUser: props.currentUser,
    leaseState: props.leaseState,
    departed: props.departed,
  };
  const disabledReason = currentUserHoldsPane(sendProps) || props.takeoverAvailable === false
    ? sendDisabledReason(sendProps)
    : takeControlDisabledReason(sendProps);
  if (disabledReason !== null) {
    return { disabled: true, notice: "answer unavailable", detail: disabledReason };
  }
  if (
    props.pendingRequestId !== undefined
    && props.pendingRequestId !== null
    && props.answerRecord?.requestId !== props.pendingRequestId
  ) {
    return { disabled: true, notice: "answer pending" };
  }
  if (
    props.answerRecord !== undefined
    && props.questionId !== undefined
    && props.answerRecord.questionId !== props.questionId
  ) {
    return { disabled: false, notice: null };
  }
  return props.answerRecord === undefined
    ? { disabled: false, notice: null }
    : answerRecordState(props.answerRecord);
}

export function killControlState(occurrenceId: string | undefined): KillControlState {
  return occurrenceId === undefined
    ? { disabled: true, notice: killUnavailableReason }
    : { disabled: false, notice: null };
}

/**
 * What this screen reads of a kill, declared here rather than imported: the kill feature owns the
 * record, and a source import across features is the cycle the dependency fence refuses.
 */
export interface StartingKillReading {
  readonly status: "confirming" | "ending" | "stalled" | "departed" | "failed";
  readonly waitedMs?: number | undefined;
  readonly errorCode?: string | undefined;
  readonly errorMessage?: string | undefined;
}

/** What a click will do. There is deliberately no value meaning "nothing happens" (CAI-1874). */
type StartingKillAction = "kill" | "claim-then-kill" | "none";

export interface StartingKillState {
  readonly canKill: boolean;
  readonly busy: boolean;
  readonly notice: string | null;
  readonly action: StartingKillAction;
}

/**
 * The operator's words for a refused kill. The sidecar's message names leases and launches, which
 * stay off this screen, so only the typed code is read here; the page logs it.
 */
export const KILL_REFUSAL_WORDS = {
  "target-has-no-session": `${PRODUCT_NAME} could not match this kill to the agent; reload and try again`,
  "target-not-found": "the agent is no longer there",
  "already-owned": "the request was refused",
  "no-lease": "the request was refused",
  "stale-owner": "the request was refused",
  "machine-not-connected": "its machine is not connected",
  "feed-unavailable": "its machine is not reporting right now",
  "kill-refused-by-daemon": "the machine would not close the terminal",
  "kill-not-sent": "the kill never reached the machine",
  "validation-failed": "this machine cannot close terminals",
} as const satisfies Readonly<Record<string, string>>;

function killRefusalText(errorCode: string | undefined): string {
  if (errorCode === undefined) {
    return "kill did not go through: no answer came back";
  }
  const words = (KILL_REFUSAL_WORDS as Readonly<Record<string, string>>)[errorCode];
  return `kill did not go through: ${words ?? "the machine refused it"}`;
}

function startingKillNotice(record: StartingKillReading, feedIsLive: boolean): string {
  switch (record.status) {
    case "confirming":
      return "kill pending";
    case "ending":
      return "kill sent; waiting for the pane to close";
    case "stalled":
      return feedIsLive
        ? `the kill did not take after ${String(Math.round((record.waitedMs ?? 0) / 1_000))}s`
        : "kill sent; waiting for the pane to close";
    case "departed":
      return "the agent is gone";
    case "failed":
      return killRefusalText(record.errorCode);
  }
}

/**
 * Unlike renderedKillState, a refusal stays visible here as its own notice, because a stuck
 * row that goes quiet after a click reads as nothing happening (CAI-1874).
 */
export function startingKillState(
  record: StartingKillReading | undefined,
  occurrenceId: string | undefined,
  feedIsLive: boolean,
  leaseHeld: boolean,
): StartingKillState {
  if (occurrenceId === undefined) {
    return { canKill: false, busy: false, notice: killUnavailableReason, action: "none" };
  }
  // A non-holder claims first and kills on the grant, the way the session screen's kill does. The
  // button is never enabled for a click the page would drop.
  const readyAction: StartingKillAction = leaseHeld ? "kill" : "claim-then-kill";
  if (record === undefined) {
    return { canKill: true, busy: false, notice: null, action: readyAction };
  }
  // An open confirmation has sent nothing, so it blocks the button without reading as a kill under way.
  const busy = record.status === "ending"
    || (record.status === "stalled" && !feedIsLive);
  const canKill = !busy && record.status !== "confirming" && record.status !== "departed";
  return {
    canKill,
    busy,
    notice: startingKillNotice(record, feedIsLive),
    action: canKill ? readyAction : "none",
  };
}

export function shouldRenderDidNotTake(
  killState: KillState,
  feedState: FeedState,
  evidence: KillEvidence | undefined,
): boolean {
  return killState === "did-not-take" && feedState === "live" && evidence !== undefined;
}

/** The terminal's connection as the agent page draws it. */
export type TerminalConnectionState = "connecting" | "attached" | "resyncing" | "backing-off" | "detached";

const CONNECTION_LINES: Record<TerminalConnectionState, string | null> = {
  connecting: "Connecting",
  attached: null,
  resyncing: "Reconnecting",
  "backing-off": "Reconnecting",
  detached: "Disconnected",
};

/**
 * What the agent page says about the terminal when it is not simply attached: the connection's
 * state and any output it dropped, or null when there is nothing to say.
 */
export function terminalStateLine(frameState: TerminalConnectionState, droppedOutput: boolean): string | null {
  const parts = [CONNECTION_LINES[frameState] ?? null, droppedOutput ? "Some output was dropped" : null]
    .filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
}

const SEND_OUTCOME_LINES: Record<RecentSend["status"], string | null> = {
  sent: null,
  delivered: null,
  started: null,
  seen: "Sent",
  "not-received": "Receipt not confirmed",
  canceled: "Canceled",
  pending: "Send not started yet",
  "not-seen": "Send not seen in the pane",
  unconfirmed: "Send not confirmed",
  failed: "Send failed",
  unknown: "Send outcome unknown",
};

export interface SendOutcomeLine {
  readonly text: string;
  /** The machine's own words on what happened, when it gave any. */
  readonly detail: string | null;
  /** When "Sent" became true; it goes away shortly after. */
  readonly seenAt?: string;
}

/** The latest send's outcome when it went wrong or is unknown, or null; a later send replaces it. */
export function latestSendOutcomeLine(sends: readonly RecentSend[]): SendOutcomeLine | null {
  let latest: RecentSend | undefined;
  for (const send of sends) {
    const sentMs = Date.parse(send.sentAt);
    if (latest === undefined || !(Date.parse(latest.sentAt) > sentMs)) {
      latest = send;
    }
  }
  if (latest === undefined || (latest.kind === "input" && latest.status === "seen")) {
    return null;
  }
  if (latest.deliveryNote === "Prompt not sent" && (latest.status === "not-seen" || latest.status === "unconfirmed")) {
    return { text: NOT_SENT_NOTICE, detail: latest.deliveryNote };
  }
  if (latest.deliveryOutcome === "held" && (latest.status === "not-seen" || latest.status === "unconfirmed")) {
    return { text: "Send held", detail: latest.errorMessage ?? latest.unknownReason ?? latest.deliveryNote ?? null };
  }
  if (latest.delivery === "queue" && (latest.status === "sent" || latest.status === "delivered")) {
    return { text: "Queued", detail: null };
  }
  const text = SEND_OUTCOME_LINES[latest.status] ?? null;
  if (text === null) {
    return null;
  }
  if (latest.status === "seen") {
    return { text, detail: null, ...(latest.seenAt === undefined ? {} : { seenAt: latest.seenAt }) };
  }
  return { text, detail: latest.errorMessage ?? latest.unknownReason ?? latest.deliveryNote ?? null };
}
