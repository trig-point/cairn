import { PINNED_PANE_SIZE } from "@cairn/contract";
import type {
  ErrorMessage,
  PaneAttachMessage,
  PaneDetachMessage,
  PaneResizeMessage,
  PaneResizedMessage,
  ServerMessage,
} from "@cairn/contract";
import type { TerminalConnectionFailure } from "../../shared/ui/terminal-failure-notice.tsx";
import type { AgentSocketStatus, SidecarSocketFailure } from "../transport/index.ts";

import {
  createPaneReducerState,
  reducePaneFrame,
  type PaneFrameEpochReason,
  type PaneFrameReduction,
  type PaneReducerState,
} from "./reducer.ts";

export type PaneConnectionState =
  | "connecting"
  | "attached"
  | "resyncing"
  | "backing-off"
  | "detached";

export type PaneMachineFailure =
  | "hello-send-failed"
  | "parse-failed"
  | "ack-mismatch"
  | "version-mismatch"
  | "server-error"
  | "terminal-creation-failed"
  | "attach-send-failed"
  | "detach-send-failed"
  | "resize-send-failed"
  | "transport-failed"
  | "reconnect-disabled"
  | "reconnect-exhausted"
  | "frame-too-large";

const FAILURE_COPY = {
  "hello-send-failed": ["Could not connect to the terminal.", "Hello send failed."],
  "parse-failed": ["Could not read a terminal message.", "Parse failed."],
  "ack-mismatch": ["The terminal sent an unexpected reply.", "Hello acknowledgement mismatch."],
  "version-mismatch": ["This app and the terminal use different versions.", "Hello protocol version mismatch."],
  "server-error": ["The host reported a terminal error.", "Server error."],
  "terminal-creation-failed": ["Could not open the terminal display.", "Terminal creation failed."],
  "attach-send-failed": ["Could not attach to the terminal.", "Attach send failed."],
  "detach-send-failed": ["Could not disconnect from the terminal.", "Detach send failed."],
  "resize-send-failed": ["Could not resize the terminal.", "Resize send failed."],
  "transport-failed": ["Lost connection to the terminal.", "Socket connection failed."],
  "reconnect-disabled": ["The terminal cannot reconnect automatically.", "Reconnect is disabled."],
  "reconnect-exhausted": ["Could not reconnect to the terminal.", "Reconnect attempts exhausted."],
  "frame-too-large": ["The terminal sent too much data at once. Reload to reconnect.", "A frame was too large to send."],
} as const satisfies Record<PaneMachineFailure, readonly [string, string]>;

export function formatMachineFailure(failure: PaneMachineFailure): TerminalConnectionFailure {
  const [line, details] = FAILURE_COPY[failure];
  return { line, details };
}

export const DISPLAY_FAILURE = formatMachineFailure("terminal-creation-failed");

export function formatSocketFailure(failure: SidecarSocketFailure): TerminalConnectionFailure {
  const notice = formatMachineFailure(failure.type);
  return failure.type === "server-error"
    ? { ...notice, details: `Server error (${failure.code}): ${failure.message}` }
    : notice;
}

type PaneMachineDetachedReason =
  | "requested"
  | "server-detached"
  | "socket-closed"
  | "missing-auth"
  | "disabled"
  | "socket-failure"
  | "reconnect-disabled"
  | "reconnect-exhausted"
  | "terminal-creation-failed"
  | "frame-too-large";

export interface PaneConnectionConfig {
  readonly nodeId: string;
  readonly sessionId: string;
  readonly paneId: string;
  readonly occurrenceId?: string;
  readonly maxReconnectAttempts?: number;
  readonly reconnect?: boolean;
  /** The host keeps the pane at one size, so this page sends none. */
  readonly fixedSize?: boolean;
  /** The grid a kept pane is drawn at, which an attach names too. */
  readonly fixedGrid?: PaneGeometry | undefined;
  /** False while the view is switched off. Omitted reads as on. */
  readonly enabled?: boolean | undefined;
}

export type PaneGeometry = NonNullable<PaneAttachMessage["geometry"]>;

/** What a page knows about its own lease: the fields the pane needs out of LeaseState. */
export type PaneLeaseReading = Readonly<{ kind: string; epoch: number; reason?: string | null | undefined }>;

/**
 * The pane's resize authority is the page's lease reading. The holder's page sizes the pane; with
 * no holder, the last page that viewed it does (decision 24). A reading of another holder, or none
 * at all, sends nothing the sidecar would refuse.
 */
type PaneResizeAuthority = PaneLeaseReading;

const DEFAULT_MAX_ATTACH_RETRIES = 5;

/** Failed attempts after which a backing-off pane no longer looks like a blip. */
const PANE_NOT_CONNECTED_AFTER_ATTEMPTS = 3;

/** Unrequested detach reasons that a new attempt can clear. */
const RETRYABLE_DETACH_REASONS: ReadonlySet<PaneMachineDetachedReason | undefined> = new Set([
  "socket-closed",
  "socket-failure",
  "reconnect-disabled",
  "reconnect-exhausted",
]);

/** Whether the pane is waiting out a failure, and can start a new attempt now instead of waiting for a timer. */
function paneStreamRetryable(state: PaneMachineState): boolean {
  return state.connectionState === "backing-off"
    || (state.connectionState === "detached" && RETRYABLE_DETACH_REASONS.has(state.reason));
}

/**
 * Whether the pane's stream has failed long enough to show the failure: detached by a failure, or
 * backing off past a few attempts on either the socket (`socketAttempts`) or the attach itself.
 */
export function paneNotConnected(state: PaneMachineState, socketAttempts: number): boolean {
  if (state.connectionState === "backing-off") {
    return Math.max(socketAttempts, state.attachFailureCount) >= PANE_NOT_CONNECTED_AFTER_ATTEMPTS;
  }
  return paneStreamRetryable(state);
}

const VIEWING_LEASE_KINDS: ReadonlySet<string> = new Set(["yours", "unclaimed", "lease-unknown"]);

function holdsLease(authority: PaneResizeAuthority | undefined): boolean {
  return authority?.kind === "yours";
}

function mayViewPane(authority: PaneResizeAuthority | undefined): boolean {
  return authority !== undefined && VIEWING_LEASE_KINDS.has(authority.kind);
}

// A release by lapse or disconnect reads "stale-owner", but nobody holds the pane after it.
const LAPSED_HOLD_REASONS: ReadonlySet<string> = new Set(["expired", "disconnected"]);

/** Every lease reading is authoritative, so a page that loses the lease stops at once. */
export function paneLeaseChangedEvent(reading: PaneLeaseReading | undefined): PaneMachineEvent {
  if (reading === undefined) return { type: "lease-changed", authority: undefined };
  const lapsed = reading.kind === "stale-owner" && LAPSED_HOLD_REASONS.has(reading.reason ?? "");
  return { type: "lease-changed", authority: { kind: lapsed ? "unclaimed" : reading.kind, epoch: reading.epoch } };
}

/**
 * The page's latest resize send. A reply or a refusal acts only when it answers this send for the
 * pane now shown, never by comparing geometries: a revert legitimately carries other rows.
 */
type PaneResizeSend = Readonly<{
  requestId: string;
  kind: "view" | "holder";
  nodeId: string;
  sessionId: string;
  paneId: string;
  occurrenceId: string | undefined;
  epoch: number;
}>;

export interface PaneMachineState extends PaneConnectionConfig {
  readonly connectionState: PaneConnectionState;
  readonly reducerState: PaneReducerState;
  readonly activeAttachRequestId: string | undefined;
  readonly activeDetachRequestId: string | undefined;
  readonly attachCount: number;
  readonly attachFailureCount: number;
  readonly detachCount: number;
  readonly socketStatus: AgentSocketStatus;
  readonly note: PaneMachineFailure | undefined;
  readonly reason: PaneMachineDetachedReason | undefined;
  readonly epochReason: PaneFrameEpochReason | undefined;
  readonly droppedOutput: boolean;
  readonly geometry: PaneGeometry | undefined;
  readonly resizeAuthority: PaneResizeAuthority | undefined;
  readonly sentResizeGeometry: PaneGeometry | undefined;
  readonly resizeTarget?: PaneGeometry | undefined;
  readonly resizeReverted?: boolean;
  readonly resizeRecovery?: boolean;
  readonly settledResizeGeometry?: PaneGeometry | undefined;
  readonly nativeGeometry?: PaneGeometry | undefined;
  /** Counts every resize for the controller's life, so no two sends share a request id. */
  readonly resizeCount: number;
  readonly latestResizeSend: PaneResizeSend | undefined;
  /** A view that has not been sent yet: the page opened or refocused the pane. */
  readonly viewPending: boolean;
  /** The page is visible and focused, which is when a non-holder sends. Undefined until the page says. */
  readonly viewFocused: boolean | undefined;
  /** The size this page would fit at the operator's text size, whether or not it is watching. */
  readonly ownFit: PaneGeometry | undefined;
  /**
   * A question box or soft keyboard covers part of the page. No resize is sent while it does, and
   * fits measured under it are ignored, so the pane keeps its size until the cover clears. CAI-4035.
   */
  readonly layoutHeld: boolean;
  /** The host keeps the pane at one size, so this page sends none. */
  readonly fixedSize: boolean;
}

type PaneMachineCommandType = "attach" | "detach" | "resize";

export type PaneMachineEvent =
  | { readonly type: "socket-status"; readonly status: AgentSocketStatus }
  | { readonly type: "socket-authenticated" }
  | { readonly type: "server-message"; readonly message: ServerMessage; readonly nativeGeometry?: PaneGeometry }
  | { readonly type: "resize-timed-out"; readonly requestId: string; readonly nativeGeometry?: PaneGeometry }
  | {
      readonly type: "socket-failure";
      readonly failure: PaneMachineFailure;
      readonly requestId?: string;
      readonly code?: ErrorMessage["code"];
      readonly nativeGeometry?: PaneGeometry;
    }
  | {
      readonly type: "command-send-failed";
      readonly commandType: PaneMachineCommandType;
    }
  | { readonly type: "config-changed"; readonly config: PaneConnectionConfig }
  | { readonly type: "attach-retry-ready" }
  | { readonly type: "stream-stalled"; readonly requestId: string | undefined }
  | { readonly type: "retry" }
  | { readonly type: "detach"; readonly requestId?: string }
  | {
      readonly type: "browser-resized";
      readonly geometry?: PaneGeometry | undefined;
      readonly resizeTarget?: PaneGeometry | undefined;
      readonly ownFit?: PaneGeometry | undefined;
    }
  | { readonly type: "lease-changed"; readonly authority: PaneResizeAuthority | undefined }
  | { readonly type: "viewed" }
  | { readonly type: "view-focus-changed"; readonly focused: boolean }
  | {
      readonly type: "layout-hold-changed";
      readonly held: boolean;
      /** A release carries the page's first fit measured after the cover clears. */
      readonly geometry?: PaneGeometry;
      readonly resizeTarget?: PaneGeometry;
      readonly ownFit?: PaneGeometry;
    }
  | { readonly type: "fixed-size-changed"; readonly fixed: boolean; readonly grid?: PaneGeometry | undefined }
  | { readonly type: "terminal-creation-failed" };

export type PaneMachineCommand =
  | { readonly type: "attach"; readonly message: PaneAttachMessage }
  | { readonly type: "detach"; readonly message: PaneDetachMessage }
  | { readonly type: "resize"; readonly message: PaneResizeMessage }
  | { readonly type: "reset-terminal" };

export interface PaneMachineTransition {
  readonly state: PaneMachineState;
  readonly command: PaneMachineCommand | undefined;
  readonly commands: readonly PaneMachineCommand[];
  readonly frame: PaneFrameReduction | undefined;
  readonly resyncAccepted: boolean;
}

function transition(
  state: PaneMachineState,
  commands: readonly PaneMachineCommand[] = [],
  frame: PaneFrameReduction | undefined = undefined,
  resyncAccepted = false,
): PaneMachineTransition {
  return {
    state,
    command: commands[0],
    commands,
    frame,
    resyncAccepted,
  };
}

function noChange(
  state: PaneMachineState,
  frame: PaneFrameReduction | undefined = undefined,
): PaneMachineTransition {
  return transition(state, [], frame);
}

function attachCommand(state: PaneMachineState, requestId: string): PaneMachineCommand {
  // A kept pane is never attached at an older fit of this page.
  const geometry = state.fixedSize ? state.fixedGrid ?? { width: PINNED_PANE_SIZE.columns, height: PINNED_PANE_SIZE.rows } : state.geometry;
  return {
    type: "attach",
    message: state.occurrenceId === undefined
      ? {
          type: "pane.attach",
          requestId,
          nodeId: state.nodeId,
          sessionId: state.sessionId,
          paneId: state.paneId,
          ...(geometry === undefined ? {} : { geometry }),
        }
      : {
          type: "pane.attach",
          requestId,
          nodeId: state.nodeId,
          occurrenceId: state.occurrenceId,
          paneId: state.paneId,
          ...(geometry === undefined ? {} : { geometry }),
        },
  };
}

/** Builds one resize and records it as the page's latest send. */
function sendResize(
  state: PaneMachineState,
  kind: PaneResizeSend["kind"],
  geometry: PaneGeometry,
): Readonly<{ state: PaneMachineState; command: PaneMachineCommand }> {
  const resizeCount = state.resizeCount + 1;
  const requestId = `${state.paneId}-resize-${String(resizeCount)}`;
  // The wire's epoch starts at 1; with no holder the sidecar reads no epoch at all.
  const epoch = Math.max(1, state.resizeAuthority?.epoch ?? 1);
  const common = {
    type: "pane.resize",
    requestId,
    nodeId: state.nodeId,
    paneId: state.paneId,
    epoch,
    geometry,
  } as const;
  return {
    state: {
      ...state,
      resizeCount,
      latestResizeSend: {
        requestId,
        kind,
        nodeId: state.nodeId,
        sessionId: state.sessionId,
        paneId: state.paneId,
        occurrenceId: state.occurrenceId,
        epoch,
      },
      // A holder's send carries its own fit, so it answers a pending view as well.
      ...(kind === "holder" ? { sentResizeGeometry: geometry, viewPending: false } : {}),
      resizeReverted: false,
    },
    command: {
      type: "resize",
      message: state.occurrenceId === undefined
        ? { ...common, sessionId: state.sessionId }
        : { ...common, occurrenceId: state.occurrenceId },
    },
  };
}

/**
 * One resize per settled geometry from the lease holder. The sent geometry is remembered so a
 * re-attach at an unchanged size does not send a second one.
 */
function holderResize(
  state: PaneMachineState,
): Readonly<{ state: PaneMachineState; command: PaneMachineCommand }> | undefined {
  const geometry = state.resizeTarget ?? (state.resizeRecovery ? undefined : state.geometry);
  if (paneOff(state) || state.fixedSize || state.layoutHeld || !holdsLease(state.resizeAuthority) || geometry === undefined) {
    return undefined;
  }
  if (geometryMatches(state.sentResizeGeometry, geometry)) {
    return undefined;
  }
  return sendResize(state, "holder", geometry);
}

/**
 * A pending view goes once the pane is attached and the page knows its own fit, at every reading
 * that may size the pane; other readings keep it for later. A holder's view is a holder send.
 */
function flushPendingView(result: PaneMachineTransition): PaneMachineTransition {
  const { state } = result;
  if (
    !state.viewPending
    || paneOff(state)
    || state.layoutHeld
    || state.fixedSize
    || state.connectionState !== "attached"
    || state.ownFit === undefined
    || !mayViewPane(state.resizeAuthority)
    // A page nobody is looking at keeps its view; the next look sends it.
    || (!holdsLease(state.resizeAuthority) && state.viewFocused === false)
  ) {
    return result;
  }
  const sent = sendResize(
    { ...state, viewPending: false },
    holdsLease(state.resizeAuthority) ? "holder" : "view",
    state.ownFit,
  );
  const commands = [...result.commands, sent.command];
  return { ...result, state: sent.state, command: commands[0], commands };
}

function paneIdentityMatches(state: PaneMachineState, send: PaneResizeSend | undefined): boolean {
  return send !== undefined
    && send.nodeId === state.nodeId
    && send.sessionId === state.sessionId
    && send.paneId === state.paneId
    && send.occurrenceId === state.occurrenceId;
}

function resizeRequestMatches(state: PaneMachineState, requestId: string | undefined): boolean {
  const send = state.latestResizeSend;
  return send !== undefined
    && requestId === send.requestId
    && paneIdentityMatches(state, send)
    && viewerSeesPaneSize(state)
    && (send.kind === "view"
      || (holdsLease(state.resizeAuthority) && send.epoch === state.resizeAuthority?.epoch));
}

export function holderResizePending(state: PaneMachineState, requestId: string | undefined): boolean {
  return state.latestResizeSend?.kind === "holder" && resizeRequestMatches(state, requestId);
}

/** Whether a `pane.resized` answers this page's latest send for the pane it shows now. */
export function resizeReplyMatches(state: PaneMachineState, message: ServerMessage): boolean {
  return message.type === "pane.resized"
    && "paneId" in message
    && message.nodeId === state.nodeId
    && message.paneId === state.paneId
    && resizeRequestMatches(state, message.requestId);
}

const RESIZE_LEASE_REFUSALS: ReadonlySet<string> = new Set(["no-lease", "stale-owner", "target-not-found"]);

/**
 * A lease refusal of a resize is shown only when it answers the page's latest send, for the pane
 * shown now, and that send was a holder's: a refused view is expected and signals no fault.
 */
export function resizeRefusalShown(
  state: PaneMachineState,
  code: string,
  requestId: string | undefined,
): boolean {
  // Only resize ids carry this marker; an attach or detach refusal is judged as before.
  if (requestId?.includes("-resize-") !== true) {
    return true;
  }
  if (!RESIZE_LEASE_REFUSALS.has(code)) {
    return true;
  }
  return holderResizePending(state, requestId);
}

function detachCommand(
  config: PaneConnectionConfig,
  requestId: string,
): PaneMachineCommand {
  return {
    type: "detach",
    message: config.occurrenceId === undefined
      ? {
          type: "pane.detach",
          requestId,
          nodeId: config.nodeId,
          sessionId: config.sessionId,
          paneId: config.paneId,
        }
      : {
          type: "pane.detach",
          requestId,
          nodeId: config.nodeId,
          occurrenceId: config.occurrenceId,
          paneId: config.paneId,
        },
  };
}

/**
 * The reset notice names what the viewer lost. An overflow skips output they never saw and an
 * oversized frame delivers no screen; a resubscribe or a resize redelivers the whole screen, and
 * the scrollback is rebuilt from rows already read, so those cost them nothing.
 */
function lostContentReason(
  epochReason: PaneFrameEpochReason | undefined,
): PaneFrameEpochReason | undefined {
  return epochReason === "overflow" || epochReason === "frame-too-large" ? epochReason : undefined;
}

function resetTerminalCommand(): PaneMachineCommand {
  return { type: "reset-terminal" };
}

function activeRequestMatches(state: PaneMachineState, requestId: string): boolean {
  return state.activeAttachRequestId === requestId;
}

function configMatches(
  state: PaneMachineState,
  config: PaneConnectionConfig,
): boolean {
  return state.nodeId === config.nodeId
    && state.sessionId === config.sessionId
    && state.paneId === config.paneId
    && state.occurrenceId === config.occurrenceId;
}

/** A switched-off view, or one with no pane, attaches to nothing and sizes nothing. */
function paneOff(state: PaneConnectionConfig): boolean {
  return state.enabled === false || state.paneId === "";
}

function attachRetryCap(state: PaneMachineState): number {
  const configuredCap = state.maxReconnectAttempts ?? DEFAULT_MAX_ATTACH_RETRIES;
  return Number.isFinite(configuredCap)
    ? Math.max(0, Math.floor(configuredCap))
    : Number.POSITIVE_INFINITY;
}

function stateWithSocketStatus(
  state: PaneMachineState,
  status: AgentSocketStatus,
): PaneMachineState {
  // Socket recovery must not restart an exhausted attach budget.
  if (state.attachFailureCount > attachRetryCap(state)) {
    return state.socketStatus === status ? state : { ...state, socketStatus: status };
  }
  const connectionState = connectionStateForSocketStatus(status);
  const reason = state.reason === "terminal-creation-failed"
    ? state.reason
    : connectionState === "detached"
      ? detachedReasonForSocketStatus(status, state.reason)
      : undefined;
  if (
    state.socketStatus === status
    && state.connectionState === connectionState
    && state.activeAttachRequestId === undefined
    && state.activeDetachRequestId === undefined
    && state.note === undefined
    && state.reason === reason
  ) {
    return state;
  }
  return {
    ...state,
    socketStatus: status,
    connectionState,
    activeAttachRequestId: undefined,
    activeDetachRequestId: undefined,
    note: undefined,
    reason,
  };
}

function connectionStateForSocketStatus(status: AgentSocketStatus): PaneConnectionState {
  if (status === "reconnecting") {
    return "backing-off";
  }
  if (status === "closed" || status === "disabled" || status === "missing-auth") {
    return "detached";
  }
  return "connecting";
}

function detachedReasonForSocketStatus(
  status: AgentSocketStatus,
  currentReason: PaneMachineDetachedReason | undefined,
): PaneMachineDetachedReason {
  if (status === "missing-auth") {
    return "missing-auth";
  }
  if (status === "disabled") {
    return "disabled";
  }
  if (
    status === "closed"
    && (
      currentReason === "reconnect-disabled"
      || currentReason === "reconnect-exhausted"
      || currentReason === "terminal-creation-failed"
    )
  ) {
    return currentReason;
  }
  return "socket-closed";
}

function stateCanReattach(state: PaneMachineState): boolean {
  if (state.connectionState === "attached") {
    return false;
  }
  if (
    state.reason === "requested"
    || state.reason === "server-detached"
    || state.reason === "terminal-creation-failed"
  ) {
    return false;
  }
  return state.activeAttachRequestId === undefined
    || state.note === "attach-send-failed";
}

function attachStateForAuthenticatedSocket(
  state: PaneMachineState,
): Extract<PaneConnectionState, "connecting" | "resyncing"> {
  return state.connectionState === "resyncing" ? "resyncing" : "connecting";
}

function attachTransition(
  state: PaneMachineState,
  connectionState: Extract<PaneConnectionState, "connecting" | "resyncing">,
): PaneMachineTransition {
  if (paneOff(state)) return transition(state);
  const attachCount = state.attachCount + 1;
  const requestId = `${state.paneId}-attach-${attachCount}`;
  const nextState: PaneMachineState = {
    ...state,
    connectionState,
    reducerState: createPaneReducerState(state.paneId),
    activeAttachRequestId: requestId,
    attachCount,
    note: undefined,
    reason: undefined,
    epochReason: undefined,
  };
  // The attach carries geometry for rendering; the resize is what reaches the pty, so both go.
  const resize = holderResize(nextState);
  if (resize === undefined) {
    return transition(nextState, [attachCommand(nextState, requestId)]);
  }
  return transition(resize.state, [attachCommand(nextState, requestId), resize.command]);
}

function authenticatedSocketTransition(
  state: PaneMachineState,
): PaneMachineTransition {
  const authenticatedState = state.socketStatus === "authenticated"
    ? state
    : { ...state, socketStatus: "authenticated" as const };
  if (authenticatedState.attachFailureCount > 0
    && (authenticatedState.attachFailureCount > attachRetryCap(authenticatedState)
      || authenticatedState.connectionState === "backing-off"
      || authenticatedState.reason === "reconnect-exhausted"
      || authenticatedState.reason === "reconnect-disabled")) {
    return noChange(authenticatedState);
  }
  if (!stateCanReattach(authenticatedState)) {
    return noChange(authenticatedState);
  }
  return attachTransition(
    authenticatedState,
    attachStateForAuthenticatedSocket(authenticatedState),
  );
}

function reduceDetachedMessage(
  state: PaneMachineState,
  message: ServerMessage,
): PaneMachineTransition {
  if (message.type !== "pane.detached") {
    return noChange(state);
  }
  if (
    !("paneId" in message) || message.paneId !== state.paneId
    || ("sessionId" in message
      ? message.sessionId !== state.sessionId || state.occurrenceId !== undefined
      : message.occurrenceId !== state.occurrenceId)
    || state.activeDetachRequestId !== message.requestId
  ) {
    return noChange(state);
  }
  if (state.reason !== "requested") {
    return transition({ ...state, activeDetachRequestId: undefined });
  }
  return noChange({
    ...state,
    connectionState: "detached",
    activeAttachRequestId: undefined,
    activeDetachRequestId: undefined,
    note: undefined,
    reason: "server-detached",
  });
}

function nativeGeometryFromFrame(state: PaneMachineState, geometry: PaneGeometry | undefined): PaneGeometry | undefined {
  // The observer can render at the attach's requested size before the pane applies it.
  return geometry === undefined || geometryMatches(state.geometry, geometry) ? state.nativeGeometry : geometry;
}

function reduceSnapshotMessage(
  state: PaneMachineState,
  message: ServerMessage,
): PaneMachineTransition {
  if (message.type !== "pane.snapshot") {
    return noChange(state);
  }
  if (!("paneId" in message) || message.paneId !== state.paneId || !activeRequestMatches(state, message.requestId)) {
    return noChange(state);
  }
  const frame = reducePaneFrame(state.reducerState, message);
  if (frame.outcome === "failed") {
    return frameTooLargeTransition(state, frame);
  }
  if (frame.outcome !== "applied") {
    return noChange(state, frame);
  }
  const attachedState: PaneMachineState = {
    ...state,
    connectionState: "attached",
    attachFailureCount: 0,
    ...(state.resizeRecovery ? { geometry: frame.geometry } : {}),
    nativeGeometry: nativeGeometryFromFrame(state, frame.geometry),
    reducerState: frame.state,
    activeAttachRequestId: undefined,
    note: undefined,
    reason: undefined,
    epochReason: lostContentReason(frame.epochReason),
    droppedOutput: false,
  };
  // A lease granted while the attach was in flight was remembered but not sent, because a resize
  // before the pane is attached has nothing to resize. This is the first moment it can go.
  const pendingResize = holderResize(attachedState);
  if (pendingResize === undefined) {
    return transition(attachedState, [], frame);
  }
  return transition(pendingResize.state, [pendingResize.command], frame);
}

function reduceOutputMessage(
  state: PaneMachineState,
  message: ServerMessage,
): PaneMachineTransition {
  if (message.type !== "pane.output") {
    return noChange(state);
  }
  if (state.connectionState !== "attached") {
    return noChange(state);
  }
  const frame = reducePaneFrame(state.reducerState, message);
  if (frame.outcome === "protocol-error") {
    return reattachTransition(state, frame.epochReason);
  }
  if (frame.outcome === "failed") {
    return frameTooLargeTransition(state, frame);
  }
  if (frame.outcome !== "applied") {
    return noChange(state, frame);
  }
  return transition({
    ...state,
    reducerState: frame.state,
    nativeGeometry: nativeGeometryFromFrame(state, message.geometry),
    ...(state.resizeRecovery && frame.geometry !== undefined ? { geometry: frame.geometry } : {}),
    epochReason: frame.reset ? lostContentReason(frame.epochReason) : state.epochReason,
  }, [], frame);
}

function reduceResyncRequiredMessage(
  state: PaneMachineState,
  message: ServerMessage,
): PaneMachineTransition {
  if (message.type !== "pane.resync-required") {
    return noChange(state);
  }
  if (
    !("paneId" in message) || message.paneId !== state.paneId
    || !(
      state.connectionState === "connecting"
      || state.connectionState === "attached"
      || state.connectionState === "resyncing"
    )
  ) {
    return noChange(state);
  }
  // An oversized frame cannot be recovered by reattaching; the server would resend it.
  return message.epochReason === "frame-too-large"
    ? frameTooLargeTransition(state, undefined)
    : reattachTransition(state, message.epochReason);
}

function recoverResize(
  state: PaneMachineState,
  nativeGeometry: PaneGeometry | undefined,
  reverted?: PaneResizedMessage,
): PaneMachineTransition {
  const paneSize = state.nativeGeometry ?? nativeGeometry ?? state.settledResizeGeometry;
  // Rows-only replies echo the attempted width, which may never have reached the pane.
  const width = reverted !== undefined && reverted.confirmed !== "rows"
    ? reverted.geometry.width
    : paneSize?.width ?? (reverted === undefined ? undefined : state.geometry?.width);
  const height = reverted?.geometry.height ?? paneSize?.height;
  return reattachTransition({
    ...state,
    geometry: width === undefined || height === undefined ? undefined : { width, height },
    latestResizeSend: undefined,
    resizeTarget: state.sentResizeGeometry,
    resizeRecovery: reverted?.confirmed !== "rows" || paneSize !== undefined,
    resizeReverted: reverted !== undefined,
  }, undefined);
}

function settleViewerResize(state: PaneMachineState, message: PaneResizedMessage): PaneMachineTransition {
  const viewed = { ...state, latestResizeSend: undefined, resizeReverted: message.outcome === "reverted" };
  const width = message.confirmed === "rows" ? message.requested?.width : message.geometry.width;
  if (message.outcome !== "applied" || width === undefined) {
    return transition(viewed);
  }
  // A viewer's resize changes the pane before the next fleet listing can update its grid.
  const geometry = { width, height: message.geometry.height };
  const settled = { ...viewed, geometry, nativeGeometry: geometry };
  return geometryMatches(state.geometry, geometry) ? transition(settled) : attachTransition(settled, "resyncing");
}

function reduceServerMessage(
  state: PaneMachineState,
  message: ServerMessage,
  nativeGeometry?: PaneGeometry,
): PaneMachineTransition {
  if (message.type === "pane.detached") {
    return reduceDetachedMessage(state, message);
  }
  if (message.type === "pane.snapshot") {
    return reduceSnapshotMessage(state, message);
  }
  if (message.type === "pane.output") {
    return reduceOutputMessage(state, message);
  }
  if (message.type === "pane.resync-required") {
    return reduceResyncRequiredMessage(state, message);
  }
  if (message.type === "pane.resized" && resizeReplyMatches(state, message)) {
    const resizeReverted = message.outcome === "reverted";
    const currentGeometry = state.nativeGeometry ?? nativeGeometry;
    const replyGeometry = message.confirmed !== "rows" ? message.geometry
      : currentGeometry === undefined ? undefined : { ...currentGeometry, height: message.geometry.height };
    const acknowledged = { ...state, nativeGeometry: replyGeometry };
    if (state.latestResizeSend?.kind === "view") {
      return settleViewerResize(acknowledged, message);
    }
    if (resizeReverted) {
      return recoverResize(acknowledged, nativeGeometry, message);
    }
    return transition({
      ...acknowledged,
      latestResizeSend: undefined,
      resizeRecovery: false,
      resizeReverted: false,
      settledResizeGeometry: {
        width: message.confirmed === "rows"
          ? state.sentResizeGeometry?.width ?? message.geometry.width
          : message.geometry.width,
        height: message.geometry.height,
      },
    });
  }
  return noChange(state);
}

/**
 * Whether this viewer can still learn the pane's size: an authenticated socket, an attach not
 * dropped, and a reading that may size the pane. A resize reply outside this is ignored.
 */
function viewerSeesPaneSize(state: PaneMachineState): boolean {
  return state.socketStatus === "authenticated"
    && state.connectionState !== "detached"
    && mayViewPane(state.resizeAuthority);
}

/**
 * Outside that condition the viewer cannot see whether a desktop window still holds the pane, so it
 * stops saying so and forgets what it sent; the next attach or lease gain resends the fit once.
 */
function forgetPaneSizeOutOfSight(result: PaneMachineTransition): PaneMachineTransition {
  const { state } = result;
  if (viewerSeesPaneSize(state) || (state.resizeReverted !== true && state.sentResizeGeometry === undefined)) {
    return result;
  }
  return {
    ...result,
    state: {
      ...state,
      resizeReverted: false,
      latestResizeSend: undefined,
      sentResizeGeometry: undefined,
    },
  };
}

/** A broken chain and a server resync take the same route: drop back and ask for a baseline. */
function reattachTransition(
  state: PaneMachineState,
  epochReason: PaneFrameEpochReason | undefined,
): PaneMachineTransition {
  const reattach = attachTransition({ ...state, droppedOutput: true }, "resyncing");
  return transition(
    { ...reattach.state, epochReason: lostContentReason(epochReason) },
    reattach.commands,
    undefined,
    true,
  );
}

// An oversized frame delivers no screen, so there is nothing to recover by reattaching; the pane
// stops and states the reason instead of showing a half-written screen or looping on the request.
function frameTooLargeTransition(
  state: PaneMachineState,
  frame: PaneFrameReduction | undefined,
): PaneMachineTransition {
  return transition({
    ...state,
    connectionState: "detached",
    activeAttachRequestId: undefined,
    activeDetachRequestId: undefined,
    note: "frame-too-large",
    reason: "frame-too-large",
    epochReason: "frame-too-large",
  }, [], frame);
}

function nextDetachRequest(
  state: PaneMachineState,
  config: PaneConnectionConfig,
): { readonly requestId: string; readonly count: number } {
  const count = state.detachCount + 1;
  return {
    requestId: `${config.paneId}-detach-${count}`,
    count,
  };
}

function geometryMatches(
  currentGeometry: PaneGeometry | undefined,
  measuredGeometry: PaneGeometry | undefined,
): boolean {
  if (measuredGeometry === undefined) return currentGeometry === undefined;
  return currentGeometry !== undefined
    && currentGeometry.width === measuredGeometry.width
    && currentGeometry.height === measuredGeometry.height;
}


export const SEND_FAILURE_NOTES = {
  attach: "attach-send-failed",
  detach: "detach-send-failed",
  resize: "resize-send-failed",
} as const satisfies Record<PaneMachineCommandType, PaneMachineFailure>;

export function visiblePaneSendFailure(state: PaneMachineState): PaneMachineFailure | undefined {
  // A pane switch clears the old request. Only recovery still needs its detach to succeed.
  if (state.note === "detach-send-failed" && state.activeDetachRequestId !== undefined && state.reason !== "requested") {
    return state.note;
  }
  if (state.note === "attach-send-failed" || state.note === "resize-send-failed") {
    return state.note;
  }
  return undefined;
}

function reduceCommandSendFailure(
  state: PaneMachineState,
  commandType: PaneMachineCommandType,
): PaneMachineTransition {
  const note = SEND_FAILURE_NOTES[commandType];
  // The sent size is recorded optimistically when the command is built, so a failed resize has to
  // forget it; otherwise the next fit at the same size matches and nothing is ever resent.
  if (commandType === "resize") {
    return transition({ ...state, note, latestResizeSend: undefined, sentResizeGeometry: undefined });
  }
  if (state.note === note) {
    return noChange(state);
  }
  return transition({ ...state, note });
}

/**
 * A viewer that has just taken the lease resizes to the size it is already fitted at, so the pane
 * follows the viewer that can act on it rather than waiting for the next window drag. A new hold
 * sends even at a size sent before, because another page may have sized the pane since.
 */
function reduceLeaseChange(
  state: PaneMachineState,
  authority: PaneResizeAuthority | undefined,
): PaneMachineTransition {
  const newHold = holdsLease(authority)
    && (!holdsLease(state.resizeAuthority) || state.resizeAuthority?.epoch !== authority?.epoch);
  // The end of another page's hold is a new view for the page being looked at.
  const freed = state.resizeAuthority?.kind === "held-by-someone-else" && authority?.kind === "unclaimed";
  const nextState: PaneMachineState = {
    ...state,
    resizeAuthority: authority,
    viewPending: state.viewPending || (freed && state.viewFocused === true),
    ...(newHold ? { latestResizeSend: undefined, sentResizeGeometry: undefined } : {}),
    ...(!holdsLease(authority) ? { resizeRecovery: false, settledResizeGeometry: undefined } : {}),
  };
  if (nextState.connectionState !== "attached") {
    return noChange(nextState);
  }
  const resize = holderResize(nextState);
  if (resize === undefined) {
    return noChange(nextState);
  }
  return transition(resize.state, [resize.command]);
}

function reduceBrowserResize(
  state: PaneMachineState,
  measured: Extract<PaneMachineEvent, { readonly type: "browser-resized" }>,
): PaneMachineTransition {
  // Under a hold, only the pane's own geometry is used, and only over a settled one; fits wait
  // for the cover to clear.
  if (state.layoutHeld && (measured.geometry === undefined || state.geometry === undefined)) {
    return noChange(state);
  }
  // A recovered grid stays at the pane size while a new fit can still ask to resize the pane.
  const target = state.resizeRecovery
    ? { type: measured.type, geometry: state.geometry, resizeTarget: measured.ownFit, ownFit: measured.ownFit }
    : measured;
  const event = state.layoutHeld ? heldBrowserResize(state, target) : target;
  const ownFitUnchanged = geometryMatches(state.ownFit, event.ownFit);
  // A page that does not hold the lease sends its own fit while it is the one being looked at.
  const fittedState: PaneMachineState = ownFitUnchanged
    ? state
    : {
        ...state,
        ownFit: event.ownFit,
        viewPending: state.viewPending
          || (event.ownFit !== undefined && state.viewFocused === true && !holdsLease(state.resizeAuthority)),
      };
  const geometryUnchanged = geometryMatches(state.geometry, event.geometry);
  const resizeTargetUnchanged = geometryMatches(state.resizeTarget, event.resizeTarget);
  if (geometryUnchanged && resizeTargetUnchanged) {
    return ownFitUnchanged ? noChange(state) : transition(fittedState);
  }

  const measuredState: PaneMachineState = {
    ...fittedState,
    geometry: event.geometry,
    resizeTarget: event.resizeTarget,
  };
  if (geometryUnchanged) {
    const resize = state.connectionState === "attached" ? holderResize(measuredState) : undefined;
    return resize === undefined ? transition(measuredState) : transition(resize.state, [resize.command]);
  }
  if (state.connectionState !== "attached" && state.activeAttachRequestId === undefined) {
    return noChange(measuredState);
  }

  const connectionState = state.connectionState === "attached"
    || state.connectionState === "resyncing"
    ? "resyncing"
    : "connecting";
  // attachTransition emits the resize for the new geometry, so the fit change needs no second one.
  return attachTransition(measuredState, connectionState);
}

function heldBrowserResize(
  state: PaneMachineState,
  measured: Extract<PaneMachineEvent, { readonly type: "browser-resized" }>,
): Extract<PaneMachineEvent, { readonly type: "browser-resized" }> {
  return {
    type: "browser-resized",
    ...(measured.geometry === undefined ? {} : { geometry: measured.geometry }),
    ...(state.resizeTarget === undefined ? {} : { resizeTarget: state.resizeTarget }),
    ...(state.ownFit === undefined ? {} : { ownFit: state.ownFit }),
  };
}

/**
 * A hold ends with the page's fresh fit, measured after the cover clears, so the release sends at
 * most one resize and never the pre-hold fit.
 */
function reduceLayoutHold(
  state: PaneMachineState,
  event: Extract<PaneMachineEvent, { readonly type: "layout-hold-changed" }>,
): PaneMachineTransition {
  if (event.held) {
    return state.layoutHeld ? noChange(state) : transition({ ...state, layoutHeld: true });
  }
  const measured = reduceBrowserResize({ ...state, layoutHeld: false }, {
    type: "browser-resized",
    ...(event.geometry === undefined ? {} : { geometry: event.geometry }),
    ...(event.resizeTarget === undefined ? {} : { resizeTarget: event.resizeTarget }),
    ...(event.ownFit === undefined ? {} : { ownFit: event.ownFit }),
  });
  const alreadySent = measured.commands.some((command) => command.type === "resize");
  const resize = alreadySent || measured.state.connectionState !== "attached" ? undefined : holderResize(measured.state);
  return resize === undefined
    ? measured
    : transition(resize.state, [...measured.commands, resize.command], measured.frame);
}

// The same pane, switched off or on: its screen stays, and only the stream ends or starts.
function reduceSwitch(state: PaneMachineState, on: boolean): PaneMachineTransition {
  if (on === (state.enabled !== false)) return noChange(state);
  if (on) {
    const switched = { ...state, enabled: true };
    return state.socketStatus === "authenticated" ? attachTransition(switched, "connecting") : transition(switched);
  }
  const detach = nextDetachRequest(state, state);
  const switched = { ...state, enabled: false, detachCount: detach.count, activeAttachRequestId: undefined, latestResizeSend: undefined };
  return transition(switched, paneOff(state) ? [] : [detachCommand(state, detach.requestId)]);
}

function reduceConfigChange(
  state: PaneMachineState,
  config: PaneConnectionConfig,
): PaneMachineTransition {
  if (configMatches(state, config)) {
    // The switch can arrive with a changed size setting, which no later event would bring.
    // The setting goes first, so the attach that switching on sends names the right grid.
    const sized = reduceFixedSize(state, config.fixedSize ?? false, config.fixedGrid);
    return reduceSwitch(sized.state, config.enabled !== false);
  }

  const detachRequest = nextDetachRequest(state, state);
  const terminalCreationFailed = state.reason === "terminal-creation-failed";
  const nextConnectionState = terminalCreationFailed
    ? "detached"
    : connectionStateForSocketStatus(state.socketStatus);
  const baseState: PaneMachineState = {
    ...state,
    ...config,
    attachFailureCount: 0,
    connectionState: nextConnectionState,
    reducerState: createPaneReducerState(config.paneId),
    activeAttachRequestId: undefined,
    activeDetachRequestId: undefined,
    detachCount: detachRequest.count,
    note: undefined,
    reason: terminalCreationFailed
      ? state.reason
      : nextConnectionState === "detached"
        ? detachedReasonForSocketStatus(state.socketStatus, state.reason)
        : undefined,
    epochReason: undefined,
    droppedOutput: false,
    // Both belong to the pane that is being left. Carrying the sent size over would make a second
    // pane fitted at the same viewport compare equal and never be resized at all.
    sentResizeGeometry: undefined,
    resizeAuthority: undefined,
    resizeReverted: false,
    resizeRecovery: false,
    settledResizeGeometry: undefined,
    nativeGeometry: undefined,
    latestResizeSend: undefined,
    // The page views the new pane on its own; a view meant for the old one is not carried over.
    viewPending: false,
  };
  const commands: PaneMachineCommand[] = [
    ...(paneOff(state) ? [] : [detachCommand(state, detachRequest.requestId)]),
    resetTerminalCommand(),
  ];

  if (state.socketStatus !== "authenticated" || terminalCreationFailed) {
    return transition(baseState, commands);
  }

  const attach = attachTransition(baseState, "connecting");
  commands.push(...attach.commands);
  return transition(attach.state, commands);
}

export function createPaneMachineState(config: PaneConnectionConfig): PaneMachineState {
  return {
    ...config,
    connectionState: "connecting",
    reducerState: createPaneReducerState(config.paneId),
    activeAttachRequestId: undefined,
    activeDetachRequestId: undefined,
    attachCount: 0,
    attachFailureCount: 0,
    detachCount: 0,
    socketStatus: "idle",
    note: undefined,
    reason: undefined,
    epochReason: undefined,
    droppedOutput: false,
    geometry: undefined,
    resizeAuthority: undefined,
    sentResizeGeometry: undefined,
    resizeReverted: false,
    resizeCount: 0,
    latestResizeSend: undefined,
    viewPending: false,
    viewFocused: undefined,
    ownFit: undefined,
    layoutHeld: false,
    fixedSize: config.fixedSize ?? false,
  };
}

function serverErrorShouldDetach(
  state: PaneMachineState,
  requestId: string | undefined,
): boolean {
  return (requestId !== undefined && requestId === state.activeAttachRequestId)
    || (requestId === undefined && state.socketStatus !== "authenticated");
}

export function watchdogDetachNotFound(state: PaneMachineState, code: string, requestId?: string): boolean {
  return code === "not-found" && requestId !== undefined && requestId === state.activeDetachRequestId
    && state.reason !== "requested";
}

function reduceSocketFailure(
  state: PaneMachineState,
  event: Extract<PaneMachineEvent, { readonly type: "socket-failure" }>,
): PaneMachineTransition {
  if (event.failure === "server-error" && event.code !== undefined
    && watchdogDetachNotFound(state, event.code, event.requestId)) {
    return transition({ ...state, activeDetachRequestId: undefined });
  }
  if (event.failure === "server-error" && holderResizePending(state, event.requestId)) {
    return recoverResize(state, event.nativeGeometry);
  }
  if (
    event.failure === "server-error"
    && event.code === "resync-required"
    && event.requestId !== undefined
    && event.requestId === state.activeAttachRequestId
  ) {
    return attachFailureTransition(state);
  }
  if (
    event.failure === "server-error"
    && !serverErrorShouldDetach(state, event.requestId)
  ) {
    return state.note === event.failure
      ? noChange(state)
      : transition({ ...state, note: event.failure });
  }

  const reason = event.failure === "reconnect-disabled"
    || event.failure === "reconnect-exhausted"
    ? event.failure
    : "socket-failure";
  // A detached pane states its failure, so a reset note left over from the attempt that failed
  // would sit above a blank terminal describing a screen that never arrived.
  const nextState: PaneMachineState = {
    ...state,
    connectionState: "detached",
    activeAttachRequestId: undefined,
    activeDetachRequestId: undefined,
    note: event.failure,
    reason,
    epochReason: undefined,
  };
  if (
    state.connectionState === nextState.connectionState
    && state.activeAttachRequestId === nextState.activeAttachRequestId
    && state.activeDetachRequestId === nextState.activeDetachRequestId
    && state.note === nextState.note
    && state.reason === nextState.reason
    && state.epochReason === nextState.epochReason
  ) {
    return noChange(state);
  }
  return transition(nextState);
}

function attachFailureTransition(state: PaneMachineState): PaneMachineTransition {
  const attachFailureCount = state.attachFailureCount + 1;
  const failure = state.reconnect === false ? "reconnect-disabled" : "reconnect-exhausted";
  const retry = state.reconnect !== false && attachFailureCount <= attachRetryCap(state);
  return transition({
    ...state,
    attachFailureCount,
    connectionState: retry ? "backing-off" : "detached",
    activeAttachRequestId: undefined,
    activeDetachRequestId: undefined,
    note: retry ? undefined : failure,
    reason: retry ? undefined : failure,
    droppedOutput: true,
    epochReason: undefined,
  });
}

export function reducePaneMachine(
  state: PaneMachineState,
  event: PaneMachineEvent,
): PaneMachineTransition {
  if (event.type === "resize-timed-out") {
    return holderResizePending(state, event.requestId)
      ? recoverResize(state, event.nativeGeometry)
      : noChange(state);
  }
  const result = event.type === "attach-retry-ready"
    ? reduceAttachRetry(state)
    : event.type === "retry"
      ? reduceRetry(state)
      : event.type === "fixed-size-changed"
        ? reduceFixedSize(state, event.fixed, event.grid)
        : reducePaneMachineEvent(state, event);
  return flushPendingView(forgetPaneSizeOutOfSight(result));
}

// Turning it off counts as a new view, so the pane gets this page's size again.
function reduceFixedSize(state: PaneMachineState, fixed: boolean, grid: PaneGeometry | undefined): PaneMachineTransition {
  if (state.fixedSize === fixed) {
    return geometryMatches(state.fixedGrid, grid) || (state.fixedGrid === undefined && grid === undefined)
      ? noChange(state) : transition({ ...state, fixedGrid: grid });
  }
  return transition(fixed
    ? { ...state, fixedSize: true, fixedGrid: grid, resizeRecovery: false, resizeReverted: false, latestResizeSend: undefined }
    : { ...state, fixedSize: false, fixedGrid: undefined, sentResizeGeometry: undefined, viewPending: true });
}

/** The pane and its setting change in one event, so a new pane's setting never reaches the old pane. */
export function paneSizeEvent(state: PaneMachineState, config: PaneConnectionConfig & Readonly<{ fixedSize: boolean }>): PaneMachineEvent {
  return state.nodeId === config.nodeId && state.sessionId === config.sessionId && state.paneId === config.paneId
    && state.occurrenceId === config.occurrenceId && (state.enabled !== false) === (config.enabled !== false)
    ? { type: "fixed-size-changed", fixed: config.fixedSize, grid: config.fixedGrid }
    : { type: "config-changed", config };
}

function reduceViewFocus(state: PaneMachineState, focused: boolean): PaneMachineTransition {
  if (state.viewFocused === focused) {
    return noChange(state);
  }
  // Becoming visible and focused is a view, once per pair.
  return transition({
    ...state,
    viewFocused: focused,
    viewPending: state.viewPending || focused,
  });
}

function reduceAttachRetry(state: PaneMachineState): PaneMachineTransition {
  return state.connectionState === "backing-off" && state.socketStatus === "authenticated"
    && state.attachFailureCount <= attachRetryCap(state)
    ? attachTransition(state, "resyncing")
    : noChange(state);
}

/** The operator's Retry or a page returning to view: a fresh attach budget and an immediate attach. */
function reduceRetry(state: PaneMachineState): PaneMachineTransition {
  if (!paneStreamRetryable(state)) {
    return noChange(state);
  }
  const fresh: PaneMachineState = { ...state, attachFailureCount: 0, note: undefined, reason: undefined };
  return state.socketStatus === "authenticated"
    ? attachTransition(fresh, "connecting")
    : transition({ ...fresh, connectionState: "connecting" });
}

function reduceStreamStalled(state: PaneMachineState, requestId: string | undefined): PaneMachineTransition {
  if (state.socketStatus !== "authenticated" || requestId !== state.activeAttachRequestId) {
    return noChange(state);
  }
  if (state.connectionState !== "attached"
    && (requestId === undefined || (state.connectionState !== "connecting" && state.connectionState !== "resyncing"))) {
    return noChange(state);
  }
  const detachRequest = nextDetachRequest(state, state);
  // A replacement listener can inherit the old observation's cached screen or pending read.
  const recovery = state.connectionState === "attached"
    ? attachTransition(state, "resyncing")
    : attachFailureTransition(state);
  return transition({
    ...recovery.state, detachCount: detachRequest.count, activeDetachRequestId: detachRequest.requestId,
  }, [detachCommand(state, detachRequest.requestId), ...recovery.commands]);
}

function reducePaneMachineEvent(
  state: PaneMachineState,
  event: Exclude<PaneMachineEvent, { readonly type: "attach-retry-ready" | "retry" | "resize-timed-out" | "fixed-size-changed" }>,
): PaneMachineTransition {
  if (event.type === "stream-stalled") {
    return reduceStreamStalled(state, event.requestId);
  }

  if (event.type === "socket-authenticated") {
    return authenticatedSocketTransition(state);
  }

  if (event.type === "socket-status") {
    if (event.status === "authenticated") {
      return authenticatedSocketTransition(state);
    }
    return noChange(stateWithSocketStatus(state, event.status));
  }

  if (event.type === "socket-failure") {
    return reduceSocketFailure(state, event);
  }

  if (event.type === "command-send-failed") {
    return reduceCommandSendFailure(state, event.commandType);
  }

  if (event.type === "config-changed") {
    return reduceConfigChange(state, event.config);
  }

  if (event.type === "lease-changed") {
    return reduceLeaseChange(state, event.authority);
  }
  if (event.type === "browser-resized") {
    return reduceBrowserResize(state, event);
  }

  if (event.type === "viewed") {
    return state.viewPending ? noChange(state) : transition({ ...state, viewPending: true });
  }

  if (event.type === "layout-hold-changed") {
    return reduceLayoutHold(state, event);
  }

  if (event.type === "view-focus-changed") {
    return reduceViewFocus(state, event.focused);
  }

  if (event.type === "detach") {
    const detachRequest = nextDetachRequest(state, state);
    const nextState: PaneMachineState = {
      ...state,
      connectionState: "detached",
      activeAttachRequestId: undefined,
      activeDetachRequestId: detachRequest.requestId,
      detachCount: detachRequest.count,
      note: undefined,
      reason: "requested",
    };
    return transition(nextState, [detachCommand(state, detachRequest.requestId)]);
  }

  if (event.type === "terminal-creation-failed") {
    const nextState: PaneMachineState = {
      ...state,
      connectionState: "detached",
      activeAttachRequestId: undefined,
      activeDetachRequestId: undefined,
      note: "terminal-creation-failed",
      reason: "terminal-creation-failed",
    };
    return state.connectionState === nextState.connectionState
      && state.activeAttachRequestId === nextState.activeAttachRequestId
      && state.activeDetachRequestId === nextState.activeDetachRequestId
      && state.note === nextState.note
      && state.reason === nextState.reason
      ? noChange(state)
      : transition(nextState);
  }

  return reduceServerMessage(state, event.message, event.nativeGeometry);
}
