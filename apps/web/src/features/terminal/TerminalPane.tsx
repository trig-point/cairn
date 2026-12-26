import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { ClientMessage, ServerMessage } from "@cairn/contract";
import { CLIENT_HELLO_TIMEOUT_MILLISECONDS } from "@cairn/contract/protocol";
import { FitAddon } from "@xterm/addon-fit";
import { SerializeAddon } from "@xterm/addon-serialize";
import * as xtermModule from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useOptionalAuth } from "../../app/auth.ts";

import {
  createTerminalAdapter,
  writeTerminalFrame,
  type FitAddonAdapter,
  type TerminalAdapter,
  type TerminalDataSubscription,
  type TerminalAdapterFactory,
  type TerminalFrameApplication,
  type TerminalGeometry,
} from "./adapter.ts";
import { createBrowserFitProbe, measuredScreenCellWidth, paneContentColumns } from "./browserFitProbe.ts";
import { bindTerminalClipboard, type TerminalClipboardAccess, type TerminalClipboardBinding } from "./clipboard.ts";
import {
  createPaneTerminalController,
  shouldForwardTerminalInput,
} from "./controller.ts";
import {
  type PaneConnectionConfig,
  type PaneMachineEvent,
  type PaneMachineFailure,
  type PaneMachineState,
  type PaneLeaseReading,
  holderResizePending,
  paneLeaseChangedEvent,
  paneNotConnected,
  resizeRefusalShown,
  resizeReplyMatches,
  watchdogDetachNotFound,
} from "./state-machine.ts";
import type { PaneFrameEpochReason } from "./reducer.ts";
import {
  browserTerminalFontSizeStore,
  createTerminalFontSizeController,
  type TerminalFontSizeController,
} from "./terminal-text-size.ts";
import {
  TerminalKeyRow,
  TerminalPaneContent,
} from "./view.ts";
import type { PaneWire } from "./wire.ts";
import { createStickyCtrl, type StickyCtrl } from "./stickyCtrl.ts";
import {
  terminalKeySequence,
  terminalKeysForHarness,
  type TerminalRowKey,
} from "./keyRow.ts";
import { watchSwipeScroll } from "./swipeScroll.ts";
import { NO_COMPOSED_INPUT, trackComposedInput, type ComposedInput } from "./composedInput.ts";
import { createPaneScrollback, SCROLLBACK_LINES, type PaneScrollback } from "./scrollback.ts";
import { pageUpScrollRows, wheelScrollRows } from "./reducer.ts";
import type { PaneGrid } from "./watcher-text-fit.ts";
import {
  deliverTerminalInput,
  trackUserInput,
  type TypedTerminalInput,
  type UserInputTracker,
} from "./userInput.ts";
import { useCoarsePointer } from "../../shared/coarsePointer.ts";
import { pageLayoutSettling } from "../../shared/layoutSettling.ts";
import { NOT_SENT_NOTICE } from "../keyboard/index.ts";
import { occurrenceLeaseKey, type LeaseKey } from "../lease/index.ts";
import { usePaneRecentTransport } from "../recent-history/index.ts";
import { useOptionalSendTransport, type TerminalDataSource } from "../send/index.ts";
import {
  createClientRequestId,
  createFleetWakeProbe,
  DEFAULT_RECONNECT_DELAY_MS,
  listenForPageWake,
  useSidecarSocket,
  type SidecarSocketFailure,
} from "../transport/index.ts";

const PANE_STREAM_STALL_WINDOW_MS = 60_000;
const PANE_RESIZE_REPLY_TIMEOUT_MS = 5_000;
const TERMINAL_CONNECTION_ERROR = "Terminal stream is unavailable.";
const CONNECTOR_WAIT_NOTICE = "Waiting for this machine's connector to reconnect.";
const CONNECTOR_WAIT_OVERDUE_NOTICE = `Connector not back after ${String(
  CLIENT_HELLO_TIMEOUT_MILLISECONDS / 1_000,
)} s; reattaching when it is.`;
type XtermModuleWithCommonJsDefault = typeof xtermModule & {
  readonly default?: { readonly Terminal?: typeof xtermModule.Terminal };
};
const xtermModuleWithDefault = xtermModule as XtermModuleWithCommonJsDefault;
const terminalConstructor = xtermModule.Terminal ?? xtermModuleWithDefault.default?.Terminal;

export interface UseTerminalPaneOptions extends PaneConnectionConfig {
  readonly url: string;
  readonly token?: string;
  /** An Access session proves itself on the upgrade, so the pane socket dials with no token. */
  readonly credentialless?: boolean;
  readonly enabled?: boolean;
  readonly inputPaused?: boolean;
  /**
   * False while the machine has no connector to stream from. The pane then holds its dial and says
   * it is waiting, and attaches once this turns true. Omitted reads as ready.
   */
  readonly machineReady?: boolean;
  readonly reconnect?: boolean;
  readonly reconnectDelayMs?: number;
  readonly maxReconnectAttempts?: number;
  readonly initialData?: Uint8Array;
  /** Returns false when the page refused the keystroke. A reply never takes control. */
  readonly onSendKeys?: (input: string, source?: TerminalDataSource) => boolean | void;
  /**
   * Sends a paste, already bracketed, as one literal write. Without it, a paste takes xterm's
   * keystroke path. Returns whether the paste was sent.
   */
  readonly onPaste?: (data: string) => boolean;
  readonly nativeRows?: number;
  /**
   * The pane's own columns, known only while the machine's last applied resize still holds. With
   * both counts, a browser that does not hold the pane sizes its text so the grid fills the frame.
   */
  readonly nativeColumns?: number;
  /**
   * The page's own lease reading for this pane. Only a holder resizes the pty, so a page that
   * leaves this out renders the pane and never resizes it.
   */
  readonly leaseState?: PaneLeaseReading;
  /** The agent's harness, which picks the touch key row's set; absent or unchecked gets the common row. */
  readonly harness?: string | undefined;
  readonly noticesApart?: boolean;
  /** Set for a plain terminal, whose typed text goes out under its ID and whose size needs no lease. */
  readonly wire?: PaneWire;
}

export interface UseTerminalPaneResult {
  readonly connectionState: PaneMachineState["connectionState"];
  readonly frameState: PaneMachineState["connectionState"];
  readonly droppedOutput: boolean;
  readonly epochReason: PaneFrameEpochReason | undefined;
  readonly scrollbackLabel: string | undefined;
  readonly paneContent: React.JSX.Element;
  /** The touch key row for the page to place; null without a touch screen. */
  readonly keyRow: React.JSX.Element | null;
  readonly protocolError: string | null;
  /** The stream has failed long enough to show the failure; `retry` reopens it at once. */
  readonly notConnected: boolean;
  readonly retry: () => void;
}

function requiredTerminalToken(tokenName: string): string {
  const tokenValue = getComputedStyle(document.documentElement)
    .getPropertyValue(tokenName)
    .trim();
  if (tokenValue.length === 0) {
    throw new Error(`Missing terminal theme token ${tokenName}`);
  }
  return tokenValue;
}

type BrowserTerminalFactory = TerminalAdapterFactory & {
  readonly createdTerminal: () => xtermModule.Terminal | undefined;
  readonly createdSerializer: () => SerializeAddon | undefined;
};

const browserClipboard: TerminalClipboardAccess = {
  readText: () => navigator.clipboard?.readText() ?? Promise.reject(new Error("Clipboard is unavailable")),
  writeText: (text) => navigator.clipboard?.writeText(text) ?? Promise.reject(new Error("Clipboard is unavailable")),
};

function createBrowserTerminalFactory(fontSize: number): BrowserTerminalFactory {
  const terminalBackground = requiredTerminalToken("--color-term-bg");
  const terminalForeground = requiredTerminalToken("--color-term-fg");
  const terminalFont = requiredTerminalToken("--font-mono");
  let createdTerminal: xtermModule.Terminal | undefined;
  let createdSerializer: SerializeAddon | undefined;
  let fitHostElement: HTMLElement | undefined;

  const browserFitAddon = (): FitAddonAdapter & {
    activate(terminal: xtermModule.Terminal): void;
  } => {
    const fitAddon = new FitAddon();
    // The browser scrollbar can be wider than FitAddon's fixed allowance.
    const fitWithinPaneContent = (
      dimensions: ReturnType<FitAddonAdapter["proposeDimensions"]>,
    ): ReturnType<FitAddonAdapter["proposeDimensions"]> => {
      if (dimensions === undefined) {
        return dimensions;
      }
      if (createdTerminal === undefined || fitHostElement === undefined) {
        return dimensions;
      }
      const cellWidth = measuredScreenCellWidth(fitHostElement, createdTerminal);
      if (cellWidth === undefined) {
        return dimensions;
      }
      return { cols: Math.min(dimensions.cols, paneContentColumns(fitHostElement, cellWidth)), rows: dimensions.rows };
    };
    return {
      activate: (terminal) => fitAddon.activate(terminal),
      dispose: () => fitAddon.dispose(),
      fit: () => {
        fitAddon.fit();
        const dimensions = fitWithinPaneContent(fitAddon.proposeDimensions());
        if (
          dimensions !== undefined
          && createdTerminal !== undefined
          && (createdTerminal.cols !== dimensions.cols || createdTerminal.rows !== dimensions.rows)
        ) {
          createdTerminal.resize(dimensions.cols, dimensions.rows);
        }
      },
      proposeDimensions: () => fitWithinPaneContent(fitAddon.proposeDimensions()),
    };
  };

  return {
    createdTerminal: () => createdTerminal,
    createdSerializer: () => createdSerializer,
    createAdditionalAddons: () => {
      createdSerializer = new SerializeAddon();
      return [createdSerializer];
    },
    createFitProbe: (hostElement) => {
      fitHostElement = hostElement;
      return createBrowserFitProbe(hostElement, createdTerminal);
    },
    createTerminal: () => {
      if (terminalConstructor === undefined) {
        throw new Error("Missing xterm Terminal constructor");
      }
      createdTerminal = new terminalConstructor({
        cursorBlink: false,
        scrollback: SCROLLBACK_LINES,
        fontFamily: terminalFont,
        fontSize,
        theme: {
          background: terminalBackground,
          foreground: terminalForeground,
          cursor: terminalForeground,
        },
      });
      return createdTerminal;
    },
    createFitAddon: browserFitAddon,
  };
}

/** Reports both wheel directions so reversing a pending gesture cancels its distance. */
function watchScrollIntent(
  host: HTMLElement,
  rows: () => number,
  onNormalScreen: () => boolean,
  onIntent: (lines: number) => void,
): () => void {
  const handleWheel = (wheelEvent: WheelEvent): void => {
    // xterm hears no turn from the strip of the box its rows leave empty, so the turn is passed on to it.
    // Not on the other screen, where xterm would turn it into arrow keys, and not past a zoom gesture.
    const scroller = wheelEvent.target === host && !wheelEvent.ctrlKey && onNormalScreen()
      ? host.querySelector(".xterm:not(.enable-mouse-events) .xterm-scrollable-element")
      : null;
    if (scroller !== null) {
      wheelEvent.preventDefault();
      scroller.dispatchEvent(new WheelEvent(wheelEvent.type, wheelEvent));
      return;
    }
    if (wheelEvent.deltaY !== 0) {
      const rowCount = rows();
      const screenHeight = host.querySelector(".xterm-screen")?.getBoundingClientRect().height;
      const rowHeight = screenHeight === undefined ? undefined : screenHeight / rowCount;
      const lines = wheelScrollRows(wheelEvent.deltaY, wheelEvent.deltaMode, rowCount, rowHeight);
      if (lines !== 0 || wheelEvent.deltaY < 0) onIntent(lines);
    }
  };
  const handleKeyDown = (keyboardEvent: globalThis.KeyboardEvent): void => {
    const lines = pageUpScrollRows(keyboardEvent.key, keyboardEvent.shiftKey, rows());
    if (lines > 0) onIntent(lines);
  };
  host.addEventListener("wheel", handleWheel, { capture: true, passive: false });
  host.addEventListener("keydown", handleKeyDown, { capture: true });
  return () => {
    host.removeEventListener("wheel", handleWheel, { capture: true });
    host.removeEventListener("keydown", handleKeyDown, { capture: true });
  };
}

// Pages draw the key row outside the pane's root, but it is still the pane's.
function insidePane(paneRoot: Element | null | undefined, target: EventTarget | null): boolean {
  if (target instanceof Element && target.closest("[data-terminal-key-row]") !== null) {
    return true;
  }
  return paneRoot !== null && paneRoot !== undefined && target instanceof Node && paneRoot.contains(target);
}

/**
 * While Ctrl is held, leaving the terminal and its key row lets it go: a tap or a key press
 * elsewhere (the Chat tab, another agent in the rail), or focus moving out. Without this, a later
 * key would reach a target the operator left. Row keys keep focus where it is, so they never count.
 */
function releaseCtrlOnLeavingPane(
  held: boolean,
  paneRoot: () => Element | null | undefined,
  release: () => void,
): (() => void) | undefined {
  if (!held) {
    return undefined;
  }
  const handleOutsideInput = (inputEvent: Event): void => {
    if (!insidePane(paneRoot(), inputEvent.target)) {
      release();
    }
  };
  const handleFocusOut = (focusEvent: FocusEvent): void => {
    if (insidePane(paneRoot(), focusEvent.target) && !insidePane(paneRoot(), focusEvent.relatedTarget)) {
      release();
    }
  };
  document.addEventListener("pointerdown", handleOutsideInput, { capture: true });
  document.addEventListener("keydown", handleOutsideInput, { capture: true });
  document.addEventListener("focusout", handleFocusOut, { capture: true });
  return () => {
    document.removeEventListener("pointerdown", handleOutsideInput, { capture: true });
    document.removeEventListener("keydown", handleOutsideInput, { capture: true });
    document.removeEventListener("focusout", handleFocusOut, { capture: true });
  };
}

function touchKeyRow(
  coarsePointer: boolean,
  harness: string | undefined,
  ctrlHeld: boolean,
  onKey: (key: TerminalRowKey) => void,
): React.JSX.Element | null {
  return coarsePointer
    ? <TerminalKeyRow keys={terminalKeysForHarness(harness)} ctrlHeld={ctrlHeld} onKey={onKey} />
    : null;
}

/**
 * Ctrl toggles its hold; any other key lets Ctrl go and sends xterm's bytes for the terminal's
 * cursor mode. With no terminal there is no mode to read, so the key is refused.
 */
function pressRowKey(
  key: TerminalRowKey,
  terminal: xtermModule.Terminal | undefined,
  stickyCtrl: StickyCtrl,
  composed: ComposedInput,
  send: (data: string) => void,
  refuse: () => void,
): void {
  if (key === "ctrl") {
    stickyCtrl.toggle();
    return;
  }
  composed.sendBeforeKey((word) => send(stickyCtrl.applyToTyped(word)), () => {
    const ctrl = stickyCtrl.takeForRowKey();
    if (terminal === undefined) {
      refuse();
      return;
    }
    send(terminalKeySequence(key, { applicationCursor: terminal.modes.applicationCursorKeysMode, ctrl }));
  });
}

function formatMachineFailure(failure: PaneMachineFailure): string {
  if (failure === "hello-send-failed") {
    return `${TERMINAL_CONNECTION_ERROR} Hello send failed.`;
  }
  if (failure === "parse-failed") {
    return `${TERMINAL_CONNECTION_ERROR} Parse failed.`;
  }
  if (failure === "ack-mismatch") {
    return `${TERMINAL_CONNECTION_ERROR} Hello acknowledgement mismatch.`;
  }
  if (failure === "version-mismatch") {
    return `${TERMINAL_CONNECTION_ERROR} Hello protocol version mismatch.`;
  }
  if (failure === "server-error") {
    return `${TERMINAL_CONNECTION_ERROR} Server error.`;
  }
  if (failure === "terminal-creation-failed") {
    return `${TERMINAL_CONNECTION_ERROR} Terminal creation failed.`;
  }
  if (failure === "attach-send-failed") {
    return `${TERMINAL_CONNECTION_ERROR} Attach send failed.`;
  }
  if (failure === "detach-send-failed") {
    return `${TERMINAL_CONNECTION_ERROR} Detach send failed.`;
  }
  if (failure === "resize-send-failed") {
    return `${TERMINAL_CONNECTION_ERROR} Resize send failed.`;
  }
  if (failure === "reconnect-disabled") {
    return `${TERMINAL_CONNECTION_ERROR} Reconnect is disabled.`;
  }
  if (failure === "reconnect-exhausted") {
    return `${TERMINAL_CONNECTION_ERROR} Reconnect attempts exhausted.`;
  }
  if (failure === "frame-too-large") {
    return `${TERMINAL_CONNECTION_ERROR} A frame was too large to send.`;
  }
  return `${TERMINAL_CONNECTION_ERROR} Socket connection failed.`;
}

function formatSocketFailure(failure: SidecarSocketFailure): string {
  if (failure.type === "server-error") {
    return `${TERMINAL_CONNECTION_ERROR} Server error (${failure.code}): ${failure.message}`;
  }
  return formatMachineFailure(failure.type);
}

function machineFailureForSocket(failure: SidecarSocketFailure): PaneMachineFailure {
  return failure.type === "server-error" ? "server-error" : failure.type;
}

/** Where the terminal's Not sent is kept: a starting agent's launch until its session exists, then the session. */
function terminalInputLeaseKey(nodeId: string, sessionId: string, occurrenceId: string | undefined): LeaseKey | null {
  if (nodeId.length === 0 || sessionId.length === 0) {
    return null;
  }
  return occurrenceId === undefined || occurrenceId.length === 0
    ? { nodeId, sessionId }
    : occurrenceLeaseKey(nodeId, occurrenceId);
}

type WatchedPaneGeometry = { target: string; geometry: TerminalGeometry | undefined };

function resolveWatcherGeometry(
  leaseKind: string | undefined,
  recoveredGeometry: TerminalGeometry | undefined,
  nativeGeometry: TerminalGeometry | undefined,
  nativeRows: number | undefined,
  watcherTarget: string,
  lastWatcherGeometry: WatchedPaneGeometry | undefined,
): { geometry: TerminalGeometry | undefined; awaitingWidth: boolean } {
  if (leaseKind === "yours") return { geometry: recoveredGeometry, awaitingWidth: false };
  const previous = lastWatcherGeometry?.target === watcherTarget ? lastWatcherGeometry : undefined;
  const previousGeometry = previous?.geometry;
  const matchingGeometry = nativeRows === undefined || previousGeometry?.height === nativeRows
    ? previousGeometry
    : undefined;
  const geometry = nativeGeometry ?? matchingGeometry;
  return { geometry, awaitingWidth: geometry === undefined && previous !== undefined };
}

function paneGeometry(width?: number, height?: number): TerminalGeometry | undefined {
  return width === undefined || height === undefined ? undefined : { width, height };
}

function paneGrid(width?: number, height?: number): PaneGrid | undefined {
  return width === undefined || height === undefined ? undefined : { columns: width, rows: height };
}

export function useTerminalPane(options: UseTerminalPaneOptions): UseTerminalPaneResult {
  const {
    nodeId,
    sessionId,
    paneId,
    occurrenceId,
    url,
    token,
    credentialless,
    enabled,
    inputPaused = false,
    machineReady,
    reconnect,
    reconnectDelayMs,
    maxReconnectAttempts,
    onSendKeys,
    onPaste,
    nativeRows,
    nativeColumns,
    harness,
  } = options;
  const inputPausedRef = useRef(inputPaused);
  useLayoutEffect(() => { inputPausedRef.current = inputPaused; }, [inputPaused]);
  const wireRef = useRef(options.wire);
  wireRef.current = options.wire;
  useEffect(() => {
    const preventFileNavigation = (event: DragEvent): void => {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    };
    const rejectFileDragOutsideTargets = (event: DragEvent): void => {
      if (!event.defaultPrevented && event.dataTransfer?.types.includes("Files")) {
        event.dataTransfer.dropEffect = "none";
        event.preventDefault();
      }
    };
    window.addEventListener("dragover", rejectFileDragOutsideTargets);
    window.addEventListener("drop", preventFileNavigation);
    return () => {
      window.removeEventListener("dragover", rejectFileDragOutsideTargets);
      window.removeEventListener("drop", preventFileNavigation);
    };
  }, []);
  const coarsePointer = useCoarsePointer();
  const [ctrlHeld, setCtrlHeld] = useState(false);
  const stickyCtrlRef = useRef<StickyCtrl | undefined>(undefined);
  stickyCtrlRef.current ??= createStickyCtrl(setCtrlHeld);
  const stickyCtrl = stickyCtrlRef.current;
  const createdTerminalRef = useRef<xtermModule.Terminal | undefined>(undefined);
  const terminalHostElementRef = useRef<HTMLDivElement | null>(null);
  const composedInputRef = useRef<ComposedInput>(NO_COMPOSED_INPUT);
  // A control key held before a pause must not reach the resumed pane.
  useEffect(() => {
    stickyCtrl.release();
  }, [coarsePointer, inputPaused, nodeId, occurrenceId, paneId, sessionId, stickyCtrl]);
  useEffect(
    () => releaseCtrlOnLeavingPane(ctrlHeld, () => terminalHostElementRef.current?.parentElement, stickyCtrl.release),
    [ctrlHeld, stickyCtrl],
  );
  const waitingForConnector = enabled !== false && machineReady === false;
  const [connectorWaitOverdue, setConnectorWaitOverdue] = useState(false);
  useEffect(() => {
    setConnectorWaitOverdue(false);
    if (!waitingForConnector) {
      return undefined;
    }
    const overdueTimer = setTimeout(() => setConnectorWaitOverdue(true), CLIENT_HELLO_TIMEOUT_MILLISECONDS);
    return () => clearTimeout(overdueTimer);
  }, [waitingForConnector]);
  const leaseKind = options.leaseState?.kind;
  const leaseEpoch = options.leaseState?.epoch;
  const nativeGeometryRef = useRef<TerminalGeometry | undefined>(undefined);
  nativeGeometryRef.current = paneGeometry(nativeColumns, nativeRows);
  const initialDataRef = useRef(options.initialData);
  const nativeRowsRef = useRef(nativeRows);
  nativeRowsRef.current = nativeRows;
  const terminalAdapterRef = useRef<TerminalAdapter | undefined>(undefined);
  const terminalDataSubscriptionRef = useRef<TerminalDataSubscription | undefined>(undefined);
  const terminalClipboardRef = useRef<TerminalClipboardBinding | undefined>(undefined);
  const pendingFramesRef = useRef<TerminalFrameApplication[]>([]);
  const scrollbackRef = useRef<PaneScrollback | undefined>(undefined);
  const releaseScrollIntentRef = useRef<() => void>(() => undefined);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [scrollbackLabel, setScrollbackLabel] = useState<string | undefined>(undefined);
  const recentTransport = usePaneRecentTransport();
  const recentTransportRef = useRef(recentTransport);
  recentTransportRef.current = recentTransport;
  const recentPaneRef = useRef({ nodeId, paneId });
  recentPaneRef.current = { nodeId, paneId };
  const pendingTerminalResetRef = useRef(false);
  const socketSendRef = useRef<(message: ClientMessage) => boolean>(() => false);
  const socketCloseForReconnectRef = useRef<() => void>(() => undefined);
  const onSendKeysRef = useRef(onSendKeys);
  const onPasteRef = useRef(onPaste);
  const onSendKeysConfigRef = useRef<PaneConnectionConfig>({
    nodeId,
    sessionId,
    paneId,
    ...(occurrenceId === undefined ? {} : { occurrenceId }),
  });
  const terminalFontSizeStore = browserTerminalFontSizeStore();
  const terminalFontSizeControllerRef = useRef<TerminalFontSizeController | undefined>(undefined);
  terminalFontSizeControllerRef.current ??= createTerminalFontSizeController({ store: terminalFontSizeStore });
  const terminalFontSizeController = terminalFontSizeControllerRef.current;
  // Settings, a shortcut in another pane, or this one: every change reaches the open terminal.
  useEffect(() => terminalFontSizeStore.subscribe(() => {
    terminalAdapterRef.current?.setFontSize(terminalFontSizeStore.getSize());
  }), [terminalFontSizeStore]);
  const [protocolError, setProtocolError] = useState<string | null>(null);

  // Passive like the controller's retarget below, so both move in one flush and no keystroke falls between them.
  useEffect(() => {
    onSendKeysRef.current = onSendKeys;
    onPasteRef.current = onPaste;
    onSendKeysConfigRef.current = {
      nodeId,
      sessionId,
      paneId,
      ...(occurrenceId === undefined ? {} : { occurrenceId }),
    };
  }, [nodeId, occurrenceId, onPaste, onSendKeys, paneId, sessionId]);

  const sendTransport = useOptionalSendTransport();
  const inputLeaseKey = terminalInputLeaseKey(nodeId, sessionId, occurrenceId);
  const markNotSentRef = useRef<() => void>(() => undefined);
  const userInputRef = useRef<UserInputTracker | undefined>(undefined);
  useLayoutEffect(() => {
    markNotSentRef.current = () => {
      if (inputLeaseKey !== null) {
        sendTransport?.keyboardStore.markInputDropped(inputLeaseKey, NOT_SENT_NOTICE);
      }
    };
  });

  const sendUserInput = useCallback((typed: TypedTerminalInput): void => {
    if (!shouldForwardTerminalInput(terminalControllerRef.current?.getState(), onSendKeysConfigRef.current)) {
      markNotSentRef.current();
      return;
    }
    const wire = wireRef.current;
    if (wire !== undefined) {
      if (typed.data.length === 0) return;
      // Only an attached screen takes text: nothing is typed into a shell the operator cannot see.
      wire.type(typed.data, (message) => socketStatusRef.current === "authenticated"
        && terminalControllerRef.current?.getState().connectionState === "attached" && socketSendRef.current(message));
      takeSizeRef.current();
      return;
    }
    if (!deliverTerminalInput(typed, onSendKeysRef.current, onPasteRef.current)) {
      markNotSentRef.current();
    }
  }, []);

  // A named key or a paste is the operator's next input too, so a held Ctrl lets go unapplied.
  const handleTypedKey = useCallback((input: string): void => {
    stickyCtrl.release();
    sendUserInput({ kind: "keys", data: input });
  }, [sendUserInput, stickyCtrl]);

  const handleTerminalData = useCallback((input: string): void => {
    if (userInputRef.current?.sourceOf(input) === "user") {
      sendUserInput({ kind: "keys", data: stickyCtrl.applyToTyped(input) });
      return;
    }
    if (shouldForwardTerminalInput(terminalControllerRef.current?.getState(), onSendKeysConfigRef.current)) {
      onSendKeysRef.current?.(input, "reply");
    }
  }, [sendUserInput, stickyCtrl]);

  const handleRowKey = useCallback((key: TerminalRowKey): void => {
    pressRowKey(
      key,
      createdTerminalRef.current,
      stickyCtrl,
      composedInputRef.current,
      (data) => sendUserInput({ kind: "keys", data }),
      () => markNotSentRef.current(),
    );
  }, [sendUserInput, stickyCtrl]);

  const handleTerminalPaste = useCallback((data: string): boolean => {
    stickyCtrl.release();
    if (onPasteRef.current === undefined && onSendKeysRef.current === undefined && wireRef.current === undefined) {
      return false;
    }
    sendUserInput({ kind: "paste", data });
    return true;
  }, [sendUserInput, stickyCtrl]);

  const writePaneFrame = useCallback((application: TerminalFrameApplication): void => {
    const terminalAdapter = terminalAdapterRef.current;
    if (terminalAdapter === undefined) {
      pendingFramesRef.current.push({
        ...application,
        bytes: application.bytes.slice(),
      });
      return;
    }
    const scrollback = scrollbackRef.current;
    if (scrollback === undefined) {
      writeTerminalFrame(terminalAdapter, application);
      return;
    }
    scrollback.writeFrame(application);
  }, []);

  const sendClientMessage = useCallback((message: ClientMessage): boolean => {
    const wire = wireRef.current;
    if (wire === undefined) return socketSendRef.current(message);
    // A queued view can go out after the operator left. Dropped here, the next focus sends it.
    if (message.type === "pane.resize" && (document.visibilityState !== "visible" || !document.hasFocus())) return true;
    return socketSendRef.current(wire.outgoing(message));
  }, []);

  const closeSocketForReconnect = useCallback((): void => {
    socketCloseForReconnectRef.current();
  }, []);

  const resetTerminal = useCallback((): void => {
    const terminalAdapter = terminalAdapterRef.current;
    if (terminalAdapter === undefined) {
      pendingTerminalResetRef.current = true;
      return;
    }
    terminalAdapter.reset();
    scrollbackRef.current?.clear();
  }, []);

  const terminalControllerRef = useRef<ReturnType<typeof createPaneTerminalController> | null>(null);
  terminalControllerRef.current ??= createPaneTerminalController({
    nodeId,
    sessionId,
    paneId,
    ...(maxReconnectAttempts === undefined ? {} : { maxReconnectAttempts }),
    ...(reconnect === undefined ? {} : { reconnect }),
    send: sendClientMessage,
    closeForReconnect: closeSocketForReconnect,
    writeFrame: writePaneFrame,
    resetTerminal,
  });
  const terminalController = terminalControllerRef.current;
  if (terminalController === null) {
    throw new Error("Terminal controller was not created");
  }
  const [machineState, setMachineState] = useState(() => terminalController.getState());

  const restartStallTimerRef = useRef<((reset?: boolean) => void) | undefined>(undefined);
  const quietStreamCheckStartedRef = useRef(false);
  const watchdogOwnsWakeProbeRef = useRef(false);
  const wakeProbeRef = useRef<ReturnType<typeof createFleetWakeProbe> | undefined>(undefined);
  wakeProbeRef.current ??= createFleetWakeProbe(
    (_payload, request) => socketSendRef.current(request),
    createClientRequestId("terminal-wake"),
  );
  const wakeProbe = wakeProbeRef.current;
  const resetWakeProbe = useCallback((): void => {
    watchdogOwnsWakeProbeRef.current = false;
    wakeProbe.reset();
  }, [wakeProbe]);

  const handleMachineEvent = useCallback((event: PaneMachineEvent): void => {
    const currentTerminalController = terminalControllerRef.current;
    if (currentTerminalController === null) {
      throw new Error("Terminal controller was not created");
    }
    const previousState = currentTerminalController.getState();
    const transition = currentTerminalController.handle(event);
    const currentState = transition.state;

    if (event.type === "config-changed" || event.type === "socket-authenticated" || event.type === "retry"
      || (previousState.connectionState === "attached" && currentState.activeAttachRequestId !== undefined
        && event.type !== "stream-stalled")
      || (event.type === "server-message" && event.message.type === "pane.output"
        && transition.frame?.outcome === "applied")) {
      quietStreamCheckStartedRef.current = false;
    }
    if (transition.frame?.outcome === "applied") {
      if (event.type === "server-message" && event.message.type === "pane.snapshot") {
        if (watchdogOwnsWakeProbeRef.current) resetWakeProbe();
      } else {
        wakeProbe.noteLiveFrame();
      }
      restartStallTimerRef.current?.();
      if (transition.frame.reset) setProtocolError(null);
    }
    if (currentState.note === "frame-too-large"
      || currentState.note === "reconnect-exhausted"
      || currentState.note === "reconnect-disabled") {
      setProtocolError(formatMachineFailure(currentState.note));
    }
    if (
      event.type === "socket-authenticated"
      || (event.type === "socket-status" && event.status === "authenticated")
    ) {
      setProtocolError(null);
    }

    if (
      currentState.note === "attach-send-failed"
      || currentState.note === "detach-send-failed"
      || currentState.note === "resize-send-failed"
    ) {
      setProtocolError(formatMachineFailure(currentState.note));
    }

    if (previousState !== currentState) {
      setMachineState(currentState);
    }
  }, [resetWakeProbe, wakeProbe]);

  // A page whose window kept the focus is told by nothing else that the operator is back at it. An
  // unanswered size waits, and a "reverted" one is not sent again against the window that holds the shell.
  const takeSize = useCallback((): void => {
    const state = terminalControllerRef.current?.getState();
    if (state?.ownFit === undefined || state.latestResizeSend !== undefined || state.resizeReverted === true) return;
    if (wireRef.current?.differs(state.ownFit) === true) handleMachineEvent({ type: "viewed" });
  }, [handleMachineEvent]);
  const takeSizeRef = useRef(takeSize);
  takeSizeRef.current = takeSize;

  const recoveredGeometry = machineState.resizeRecovery ? machineState.geometry : undefined;
  const watcherTarget = JSON.stringify([nodeId, sessionId, occurrenceId, paneId]);
  const watcherReading = JSON.stringify([watcherTarget, nativeColumns, nativeRows, leaseKind, leaseEpoch]);
  const watcherReadingRef = useRef(watcherReading);
  const settledViewGeometry = useRef<TerminalGeometry | undefined>(undefined);
  if (watcherReadingRef.current !== watcherReading) {
    watcherReadingRef.current = watcherReading;
    settledViewGeometry.current = undefined;
  }
  const lastWatcherGeometry = useRef<WatchedPaneGeometry | undefined>(undefined);
  const { geometry: watcherGeometry, awaitingWidth: awaitingWatcherWidth } = resolveWatcherGeometry(
    leaseKind, recoveredGeometry, settledViewGeometry.current ?? nativeGeometryRef.current,
    nativeRows, watcherTarget, lastWatcherGeometry.current,
  );
  const watcherPaneColumns = watcherGeometry?.width;
  const watcherPaneRows = watcherGeometry?.height;
  const watcherPane = paneGrid(watcherPaneColumns, watcherPaneRows);
  const watcherPaneRef = useRef(watcherPane);
  watcherPaneRef.current = watcherPane;
  const awaitingWatcherWidthRef = useRef(awaitingWatcherWidth);
  awaitingWatcherWidthRef.current = awaitingWatcherWidth;

  // The fit must see the dropped lease before it can report new dimensions.
  useLayoutEffect(() => {
    const geometry = paneGeometry(watcherPaneColumns, watcherPaneRows);
    // An incomplete listing cannot restore a grid whose rows already changed.
    lastWatcherGeometry.current = leaseKind === "yours" || (geometry === undefined && !awaitingWatcherWidth)
      ? undefined
      : { target: watcherTarget, geometry };
    if (leaseKind !== "yours" && (geometry !== undefined || awaitingWatcherWidth)) {
      handleMachineEvent(paneLeaseChangedEvent(
        leaseKind === undefined || leaseEpoch === undefined
          ? undefined
          : { kind: leaseKind, epoch: leaseEpoch },
      ));
    }
    terminalAdapterRef.current?.setWatcherPane(paneGrid(watcherPaneColumns, watcherPaneRows), awaitingWatcherWidth);
  }, [awaitingWatcherWidth, handleMachineEvent, leaseEpoch, leaseKind, watcherPaneColumns, watcherPaneRows, watcherTarget]);

  // After the watcher effect, so new rows and columns land as one attach.
  useLayoutEffect(() => {
    terminalAdapterRef.current?.setNativeRows(nativeRows);
  }, [nativeRows]);

  // A re-attach takes back a shell that another page or a restart left at its size,
  // unless the frame already brought a send or the re-attach follows a "reverted" answer.
  const followAttach = useCallback((message: ServerMessage, before: PaneMachineState | undefined): void => {
    const state = terminalControllerRef.current?.getState();
    if (wireRef.current?.resized(message) === true && state?.resizeCount === before?.resizeCount
      && state?.resizeReverted !== true) {
      handleMachineEvent({ type: "viewed" });
    }
  }, [handleMachineEvent]);

  const handleSocketMessage = useCallback((received: ServerMessage): void => {
    if (wakeProbe.receive(received)) return;
    const wire = wireRef.current;
    const message = wire?.incoming(received) ?? received;
    const nativeGeometry = nativeGeometryRef.current;
    const event: PaneMachineEvent = { type: "server-message", message,
      ...(nativeGeometry === undefined ? {} : { nativeGeometry }) };
    const controller = terminalControllerRef.current;
    const before = controller?.getState();
    if (message.type === "pane.resized" && before !== undefined && resizeReplyMatches(before, message)) {
      if (message.outcome === "applied" && before.latestResizeSend?.kind === "view") {
        handleMachineEvent(event);
        // A terminal's page fits its own box, so it never holds its text to the size just applied.
        if (wire === undefined) settledViewGeometry.current = controller?.getState().geometry;
        return;
      }
      if (message.outcome === "reverted" && holderResizePending(before, message.requestId)) {
        handleMachineEvent(event);
        // Without a known width, fit the columns as before and use the confirmed rows.
        if (controller?.getState().resizeRecovery !== true) {
          terminalAdapterRef.current?.setSettledGeometry(message.geometry.height);
        }
        return;
      }
      const columns = message.outcome === "reverted" && message.confirmed !== "rows"
        ? message.geometry.width
        : undefined;
      terminalAdapterRef.current?.setSettledGeometry(message.geometry.height, columns);
    }
    handleMachineEvent(event);
    followAttach(message, before);
  }, [followAttach, handleMachineEvent, wakeProbe]);

  const handleSocketFailure = useCallback((failure: SidecarSocketFailure): void => {
    if (failure.type === "server-error" && wakeProbe.receive({ type: "error", requestId: failure.requestId })) return;
    if (failure.type === "server-error" && wireRef.current?.failed(failure.requestId, failure.code, failure.message) === true) return;
    const currentState = terminalControllerRef.current?.getState();
    if (
      failure.type === "server-error"
      && currentState !== undefined
      && !resizeRefusalShown(currentState, failure.code, failure.requestId)
    ) {
      return;
    }
    if (failure.type !== "server-error" || currentState === undefined
      || (!holderResizePending(currentState, failure.requestId)
        && !watchdogDetachNotFound(currentState, failure.code, failure.requestId))) {
      setProtocolError(formatSocketFailure(failure));
    }
    const nativeGeometry = nativeGeometryRef.current;
    handleMachineEvent({
      type: "socket-failure",
      failure: machineFailureForSocket(failure),
      ...(failure.type === "server-error"
        ? {
            code: failure.code,
            ...(nativeGeometry === undefined ? {} : { nativeGeometry }),
            ...(failure.requestId === undefined ? {} : { requestId: failure.requestId }),
          }
        : {}),
    });
  }, [handleMachineEvent, wakeProbe]);

  const resizeRequestId = machineState.latestResizeSend?.requestId;
  const awaitingResize = holderResizePending(machineState, resizeRequestId);
  useEffect(() => {
    if (!awaitingResize || resizeRequestId === undefined) {
      return;
    }
    const timer = window.setTimeout(() => {
      const nativeGeometry = nativeGeometryRef.current;
      handleMachineEvent({ type: "resize-timed-out", requestId: resizeRequestId,
        ...(nativeGeometry === undefined ? {} : { nativeGeometry }) });
    }, PANE_RESIZE_REPLY_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [awaitingResize, handleMachineEvent, resizeRequestId]);

  useEffect(() => {
    if (machineState.connectionState !== "backing-off" || machineState.socketStatus !== "authenticated") {
      return;
    }
    const timer = window.setTimeout(() => {
      handleMachineEvent({ type: "attach-retry-ready" });
    }, Math.max(0, reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS));
    return () => window.clearTimeout(timer);
  }, [handleMachineEvent, machineState.connectionState, machineState.socketStatus,
    machineState.attachFailureCount, machineState.nodeId, machineState.sessionId,
    machineState.paneId, machineState.occurrenceId, reconnectDelayMs]);

  // Failed socket attempts since the last good connection; the pane counts them to tell a blip from an outage.
  const [socketAttempts, setSocketAttempts] = useState(0);
  const authenticatedBeforeRef = useRef(false);
  const handleSocketAuthenticated = useCallback((): void => {
    resetWakeProbe();
    setSocketAttempts(0);
    wireRef.current?.reconnected();
    // A visible page that re-authenticates views its pane again, since the sidecar may have
    // restarted. Raised first, so a holder's resize on the reattach answers it with one send.
    // A terminal's page says so only once the new first frame shows another size.
    if (authenticatedBeforeRef.current && wireRef.current === undefined && document.visibilityState === "visible") {
      handleMachineEvent({ type: "viewed" });
    }
    authenticatedBeforeRef.current = true;
    handleMachineEvent({ type: "socket-authenticated" });
  }, [handleMachineEvent, resetWakeProbe]);

  const handleTerminalCreationFailure = useCallback((): void => {
    pendingFramesRef.current = [];
    pendingTerminalResetRef.current = false;
    setProtocolError(formatMachineFailure("terminal-creation-failed"));
    handleMachineEvent({ type: "terminal-creation-failed" });
  }, [handleMachineEvent]);

  const handleBrowserResize = useCallback((
    geometry: TerminalGeometry | undefined,
    resizeTarget?: TerminalGeometry,
    ownFit?: TerminalGeometry,
  ): void => {
    const measured = {
      ...(geometry === undefined ? {} : { geometry }),
      ...(resizeTarget === undefined ? {} : { resizeTarget }),
      ...(ownFit === undefined ? {} : { ownFit }),
    };
    // Once nothing holds the page, the adapter's first report ends the hold and carries the fresh fit.
    const releases = !pageLayoutSettling.isMoving() && terminalControllerRef.current?.getState().layoutHeld === true;
    handleMachineEvent(releases
      ? { type: "layout-hold-changed", held: false, ...measured }
      : { type: "browser-resized", ...measured });
  }, [handleMachineEvent]);

  // Visible and focused together counts as viewing the pane, reported once each time the pair begins.
  useEffect(() => {
    const reportFocus = (): void => {
      handleMachineEvent({
        type: "view-focus-changed",
        focused: document.visibilityState === "visible" && document.hasFocus(),
      });
    };
    reportFocus();
    document.addEventListener("visibilitychange", reportFocus);
    window.addEventListener("focus", reportFocus);
    window.addEventListener("blur", reportFocus);
    return () => {
      document.removeEventListener("visibilitychange", reportFocus);
      window.removeEventListener("focus", reportFocus);
      window.removeEventListener("blur", reportFocus);
    };
  }, [handleMachineEvent]);

  // A question box or soft keyboard holding the page blocks every resize this pane would send. It is
  // a layout effect so that a child's hold is in place before any passive effect can attach.
  useLayoutEffect(() => {
    const hold = (): void => handleMachineEvent({ type: "layout-hold-changed", held: true });
    if (pageLayoutSettling.isMoving()) {
      hold();
    }
    return pageLayoutSettling.onHeld(hold);
  }, [handleMachineEvent]);

  const handleTerminalFontSizeKeyDown = useCallback((keyboardEvent: KeyboardEvent<HTMLDivElement>): void => {
    const terminalHasFocus = keyboardEvent.currentTarget.contains(
      keyboardEvent.currentTarget.ownerDocument.activeElement,
    );
    if (watcherPaneRef.current !== undefined) {
      return;
    }
    terminalFontSizeController.handleKeyDown(keyboardEvent.nativeEvent, terminalHasFocus);
  }, [terminalFontSizeController]);

  useEffect(() => () => {
    handleMachineEvent({ type: "detach" });
  }, [handleMachineEvent]);

  // Use a ref callback instead of an effect: the host is absent on the first render of a freshly
  // loaded page, whose route renders a loading state until the fleet query settles. An effect sees
  // null once and never runs again, leaving the page with no terminal (CAI-1810).
  const attachTerminalHost = useCallback((terminalHost: HTMLDivElement | null): void => {
    const previousAdapter = terminalAdapterRef.current;
    if (previousAdapter !== undefined) {
      terminalAdapterRef.current = undefined;
      releaseScrollIntentRef.current();
      releaseScrollIntentRef.current = () => undefined;
      scrollbackRef.current?.dispose();
      scrollbackRef.current = undefined;
      setScrolledUp(false);
      setScrollbackLabel(undefined);
      terminalDataSubscriptionRef.current?.dispose();
      terminalDataSubscriptionRef.current = undefined;
      userInputRef.current?.dispose();
      userInputRef.current = undefined;
      createdTerminalRef.current = undefined;
      composedInputRef.current.dispose();
      composedInputRef.current = NO_COMPOSED_INPUT;
      terminalClipboardRef.current?.dispose();
      terminalClipboardRef.current = undefined;
      previousAdapter.dispose();
    }
    terminalHostElementRef.current = terminalHost;
    if (terminalHost === null) {
      return;
    }
    let terminalAdapter: TerminalAdapter;
    let terminalFactory: BrowserTerminalFactory;
    try {
      terminalFactory = createBrowserTerminalFactory(terminalFontSizeController.getSize());
      terminalAdapter = createTerminalAdapter(
        terminalHost,
        terminalFactory,
        undefined,
        handleBrowserResize,
        nativeRowsRef.current,
        watcherPaneRef.current,
        awaitingWatcherWidthRef.current,
      );
    } catch {
      handleTerminalCreationFailure();
      return;
    }
    const createdTerminal = terminalFactory.createdTerminal();
    try {
      userInputRef.current = createdTerminal === undefined ? undefined : trackUserInput(createdTerminal);
    } catch {
      terminalAdapter.dispose();
      handleTerminalCreationFailure();
      return;
    }
    if (wireRef.current !== undefined) terminalAdapter.shrinkToFrames();
    terminalAdapterRef.current = terminalAdapter;
    createdTerminalRef.current = createdTerminal;
    composedInputRef.current = trackComposedInput(createdTerminal?.textarea, stickyCtrl);
    terminalDataSubscriptionRef.current = terminalAdapter.onData(handleTerminalData);
    if (wireRef.current !== undefined) terminalHost.addEventListener("pointerdown", takeSize);
    const createdSerializer = terminalFactory.createdSerializer();
    if (createdTerminal !== undefined && createdSerializer !== undefined) {
      const scrollback = createPaneScrollback({
        terminal: createdTerminal,
        serializer: createdSerializer,
        writeFrame: (application) => writeTerminalFrame(terminalAdapter, application),
        requestRead: () => {
          const { nodeId: readNodeId, paneId: readPaneId } = recentPaneRef.current;
          return readNodeId.length > 0 && readPaneId.length > 0
            && recentTransportRef.current.readRecent(readNodeId, readPaneId) !== null;
        },
        readState: () => recentTransportRef.current.store.get(recentPaneRef.current.nodeId, recentPaneRef.current.paneId),
        onScrolledUpChange: setScrolledUp,
        onTopLabelChange: setScrollbackLabel,
        // Read by browser tests and live checks as the sign that the scrollback was rewritten.
        onRebuilt: (linesAboveScreen) => {
          terminalHost.dataset.terminalScrollbackRebuilds = String(Number(terminalHost.dataset.terminalScrollbackRebuilds ?? "0") + 1);
          terminalHost.dataset.terminalScrollbackLines = String(linesAboveScreen);
        },
      });
      scrollbackRef.current = scrollback;
      const intent = (lines: number): void => scrollback.scrollIntent(lines);
      const releaseIntent = watchScrollIntent(terminalHost, () => createdTerminal.rows,
        () => createdTerminal.buffer.active.type === "normal", intent);
      const releaseSwipe = watchSwipeScroll(terminalHost, {
        rows: () => createdTerminal.rows,
        lines: () => {
          const { viewportY, baseY } = createdTerminal.buffer.active;
          return { above: viewportY, below: baseY - viewportY };
        },
        scroll: (lines) => createdTerminal.scrollLines(lines),
      }, intent);
      releaseScrollIntentRef.current = () => {
        releaseIntent();
        releaseSwipe();
      };
    }
    if (createdTerminal !== undefined) {
      terminalClipboardRef.current = bindTerminalClipboard({
        host: terminalHost,
        terminal: createdTerminal,
        clipboard: browserClipboard,
        canStartPaste: () => !inputPausedRef.current,
        // Frames are redrawn screens, so xterm never sees the pane turn bracketed paste on; both
        // pages bracket every paste.
        bracketed: () => true,
        keepBlank: wireRef.current !== undefined,
        onPaste: handleTerminalPaste,
        onPasteFailed: () => wireRef.current?.notPasted(),
        ...(wireRef.current === undefined ? { onNamedKey: handleTypedKey } : {}),
        reportDiagnostic: (message) => console.warn(message),
      });
    }
    if (initialDataRef.current !== undefined) {
      writeTerminalFrame(terminalAdapter, {
        bytes: initialDataRef.current,
        reset: false,
        geometry: undefined,
      });
    }
    if (pendingTerminalResetRef.current) {
      terminalAdapter.reset();
      pendingTerminalResetRef.current = false;
    }
    for (const pendingFrame of pendingFramesRef.current) {
      writePaneFrame(pendingFrame);
    }
    pendingFramesRef.current = [];
  }, [
    handleBrowserResize,
    handleTerminalCreationFailure,
    handleTerminalData,
    handleTerminalPaste,
    handleTypedKey,
    stickyCtrl,
    takeSize,
    terminalFontSizeController,
    writePaneFrame,
  ]);

  // The store announces every pane's reads; the scrollback takes only the answer to its own.
  useEffect(() => {
    const applyCurrentRead = (): void => {
      scrollbackRef.current?.applyRead(recentTransport.store.get(nodeId, paneId));
    };
    applyCurrentRead();
    return recentTransport.store.subscribe(applyCurrentRead);
  }, [nodeId, paneId, recentTransport]);

  const scrollToLive = useCallback((): void => {
    scrollbackRef.current?.scrollToLive();
  }, []);

  const signInExpiry = useOptionalAuth()?.signInExpiry;
  const sidecarSocket = useSidecarSocket({
    url,
    onAuthenticated: handleSocketAuthenticated,
    onFailure: handleSocketFailure,
    onMessage: handleSocketMessage,
    onReconnectAttempt: setSocketAttempts,
    signInExpiry,
    ...(enabled === undefined && machineReady === undefined
      ? {}
      : { enabled: enabled !== false && machineReady !== false }),
    ...(reconnect === undefined ? {} : { reconnect }),
    ...(reconnectDelayMs === undefined ? {} : { reconnectDelayMs }),
    ...(maxReconnectAttempts === undefined ? {} : { maxReconnectAttempts }),
    ...(token === undefined ? {} : { token }),
    ...(credentialless === undefined ? {} : { credentialless }),
  });
  socketSendRef.current = sidecarSocket.send;
  socketCloseForReconnectRef.current = sidecarSocket.closeForReconnect;

  useEffect(() => {
    if (sidecarSocket.status !== "authenticated") resetWakeProbe();
    handleMachineEvent({ type: "socket-status", status: sidecarSocket.status });
  }, [handleMachineEvent, resetWakeProbe, sidecarSocket.status]);

  const socketStatusRef = useRef(sidecarSocket.status);
  socketStatusRef.current = sidecarSocket.status;
  const { reconnectNow, recoverOnWake } = sidecarSocket;
  const resetPaneRetry = useCallback((): void => {
    setSocketAttempts(0);
    handleMachineEvent({ type: "retry" });
  }, [handleMachineEvent]);
  const retry = useCallback((): void => {
    // A waiting or exhausted socket would otherwise sit on a timer or a spent budget. A socket closed on
    // purpose (a version mismatch) declines, and the failure stays on screen rather than a stuck "connecting".
    const socketIsWaiting = socketStatusRef.current === "reconnecting" || socketStatusRef.current === "closed";
    if (socketIsWaiting && !reconnectNow()) {
      return;
    }
    resetPaneRetry();
  }, [reconnectNow, resetPaneRetry]);

  useLayoutEffect(() => resetWakeProbe, [
    resetWakeProbe, nodeId, sessionId, occurrenceId, paneId, url, enabled, machineReady, token, credentialless,
    reconnect, reconnectDelayMs, maxReconnectAttempts,
  ]);

  const checkOpenSocket = useCallback((watchdog = false): void => {
    if (socketStatusRef.current !== "authenticated") return;
    const started = wakeProbe.start(() => {
      watchdogOwnsWakeProbeRef.current = false;
      if (document.visibilityState === "visible" && reconnectNow()) {
        handleMachineEvent({ type: "socket-status", status: "reconnecting" });
      }
    });
    if (started) watchdogOwnsWakeProbeRef.current = watchdog;
  }, [handleMachineEvent, reconnectNow, wakeProbe]);

  useEffect(() => listenForPageWake(() => {
    if (terminalControllerRef.current?.getState().connectionState === "attached") {
      quietStreamCheckStartedRef.current = false;
    }
    restartStallTimerRef.current?.(false);
    const reconnected = recoverOnWake(() => {
      resetPaneRetry();
      if (socketStatusRef.current === "authenticated") checkOpenSocket();
    });
    if (reconnected) {
      resetWakeProbe();
      handleMachineEvent({ type: "socket-status", status: "reconnecting" });
      resetPaneRetry();
    } else if (socketStatusRef.current === "connecting" || socketStatusRef.current === "reconnecting") {
      resetPaneRetry();
    }
  }), [checkOpenSocket, handleMachineEvent, recoverOnWake, resetPaneRetry, resetWakeProbe]);

  const { connectionState, activeAttachRequestId } = machineState;
  useLayoutEffect(() => {
    const awaitingSnapshot = activeAttachRequestId !== undefined
      && (connectionState === "connecting" || connectionState === "resyncing");
    if (sidecarSocket.status !== "authenticated"
      || (connectionState !== "attached" && !awaitingSnapshot)) return;
    let timer: number | undefined;
    const restartStallTimer = (reset = true): void => {
      if (!reset && timer !== undefined) return;
      window.clearTimeout(timer);
      timer = undefined;
      if (document.visibilityState !== "visible"
        || (connectionState === "attached" && quietStreamCheckStartedRef.current)) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        const current = terminalControllerRef.current?.getState();
        if (document.visibilityState !== "visible" || current?.connectionState !== connectionState
          || current.activeAttachRequestId !== activeAttachRequestId) return;
        if (recoverOnWake(() => {
          // A pending retry still needs an idle check once its stream attaches.
          quietStreamCheckStartedRef.current = connectionState === "attached";
          checkOpenSocket(true);
          handleMachineEvent({ type: "stream-stalled", requestId: activeAttachRequestId });
        })) {
          resetWakeProbe();
          handleMachineEvent({ type: "socket-status", status: "reconnecting" });
        }
      }, PANE_STREAM_STALL_WINDOW_MS);
    };
    restartStallTimerRef.current = restartStallTimer;
    restartStallTimer();
    return () => {
      window.clearTimeout(timer);
      restartStallTimerRef.current = undefined;
    };
  }, [checkOpenSocket, handleMachineEvent, connectionState, activeAttachRequestId,
    recoverOnWake, sidecarSocket.status, resetWakeProbe, nodeId, sessionId, occurrenceId, paneId,
    url, enabled, machineReady, token, credentialless, reconnect, reconnectDelayMs, maxReconnectAttempts]);

  /**
   * One effect for both, because the lease re-supply has to follow the config change rather than
   * merely be declared after it, and because the pane identity belongs in this dependency list:
   * a switch between two sessions the viewer holds reads "yours" at epoch 1 on both sides, since a
   * first claim is always epoch 1, so a lease-only list would never re-run and the config change
   * has already cleared the authority.
   */
  useEffect(() => {
    const currentState = terminalControllerRef.current?.getState();
    if (currentState === undefined) {
      return;
    }
    const paneChanged = currentState.nodeId !== nodeId
      || currentState.sessionId !== sessionId
      || currentState.paneId !== paneId
      || currentState.occurrenceId !== occurrenceId;
    if (paneChanged) {
      terminalAdapterRef.current?.setSettledGeometry(nativeRowsRef.current);
      handleMachineEvent({
        type: "config-changed",
        config: {
          nodeId,
          sessionId,
          paneId,
          ...(maxReconnectAttempts === undefined ? {} : { maxReconnectAttempts }),
          ...(reconnect === undefined ? {} : { reconnect }),
          ...(occurrenceId === undefined ? {} : { occurrenceId }),
        },
      });
    }
    handleMachineEvent(paneLeaseChangedEvent(
      leaseKind === undefined || leaseEpoch === undefined
        ? undefined
        : { kind: leaseKind, epoch: leaseEpoch },
    ));
  }, [handleMachineEvent, leaseEpoch, leaseKind, maxReconnectAttempts, nodeId, occurrenceId, paneId, reconnect, sessionId]);

  // Opening a pane in a visible page views it. This runs after the config change above, so it names this pane.
  useEffect(() => {
    if (document.visibilityState === "visible") {
      handleMachineEvent({ type: "viewed" });
    }
  }, [handleMachineEvent, nodeId, occurrenceId, paneId, sessionId]);

  const currentFrameState = machineState.connectionState;
  const keyRow = touchKeyRow(coarsePointer, harness, ctrlHeld, handleRowKey);
  const paneContent = (
    <TerminalPaneContent
      frameState={currentFrameState}
      epochReason={machineState.epochReason}
      terminalHostRef={attachTerminalHost}
      onTerminalKeyDown={handleTerminalFontSizeKeyDown}
      onBackToLive={scrolledUp ? scrollToLive : undefined}
      scrollbackLabel={scrollbackLabel}
      noticesApart={options.noticesApart}
      fittedPane={watcherPane}
    />
  );

  return {
    connectionState: machineState.connectionState,
    frameState: currentFrameState,
    droppedOutput: machineState.droppedOutput,
    epochReason: machineState.epochReason,
    scrollbackLabel,
    paneContent,
    keyRow,
    protocolError: waitingForConnector
      ? connectorWaitOverdue ? CONNECTOR_WAIT_OVERDUE_NOTICE : CONNECTOR_WAIT_NOTICE
      : protocolError,
    notConnected: !waitingForConnector && paneNotConnected(machineState, socketAttempts),
    retry,
  };
}
