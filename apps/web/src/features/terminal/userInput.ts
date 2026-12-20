import type { Terminal } from "@xterm/xterm";

import type { TerminalDataSource } from "../send/index.ts";

export interface UserInputTracker {
  /** Where the data event now being dispatched came from. Call it from an onData listener. */
  sourceOf(data: string): TerminalDataSource;
  dispose(): void;
}

type Disposable = { dispose(): void };
type CoreWithUserInput = { _core?: { coreService?: { onUserInput?: (listener: () => void) => Disposable } } };

// xterm sends mouse reports and wheel-made arrow keys from inside these events' dispatch.
const POINTER_EVENTS = [
  "mousedown",
  "mouseup",
  "mousemove",
  "wheel",
  "pointerdown",
  "pointerup",
  "pointermove",
  "touchstart",
  "touchmove",
  "touchend",
] as const;

const SGR_MOUSE_REPORT_PREFIX = "\u001b[<";
const SGR_MOUSE_REPORT_BODY = /^\d+;\d+;\d+[Mm]$/u;
const X10_MOUSE_REPORT_PREFIX = "\u001b[M";

/** Whether data is one whole mouse report, in either format xterm's mouse service emits. */
export function isMouseReport(data: string): boolean {
  if (data.startsWith(SGR_MOUSE_REPORT_PREFIX) && SGR_MOUSE_REPORT_BODY.test(data.slice(SGR_MOUSE_REPORT_PREFIX.length))) {
    return true;
  }
  return data.startsWith(X10_MOUSE_REPORT_PREFIX) && [...data.slice(X10_MOUSE_REPORT_PREFIX.length)].length === 3;
}

/**
 * Classifies each data event by xterm's own record of user input: the private
 * `coreService.onUserInput`, which xterm 6.0.0 fires just before onData for keys, input method
 * commits, touch insertion and paste, and never for its replies. Pointer data is a reply whatever
 * xterm says. Create it before any onData listener that calls sourceOf. Throws when the installed
 * xterm lacks the hook, because without it the operator's input could never take control.
 */
export function trackUserInput(terminal: Terminal): UserInputTracker {
  const coreService = (terminal as unknown as CoreWithUserInput)._core?.coreService;
  const element = terminal.element;
  if (typeof coreService?.onUserInput !== "function" || element === undefined) {
    throw new Error("xterm has no user input event, or the terminal is not open");
  }
  let markedForNextData = false;
  let currentDataIsUserInput = false;
  let pointerEvent: Event | undefined;
  const userInputSubscription = coreService.onUserInput(() => {
    markedForNextData = true;
  });
  // Registered before any consumer, so each data event reads only its own mark.
  const dataSubscription = terminal.onData(() => {
    currentDataIsUserInput = markedForNextData;
    markedForNextData = false;
  });
  const recordPointerEvent = (event: Event): void => {
    pointerEvent = event;
  };
  const pointerTarget = element.ownerDocument;
  for (const eventName of POINTER_EVENTS) {
    pointerTarget.addEventListener(eventName, recordPointerEvent, { capture: true, passive: true });
  }
  return {
    sourceOf: (data) => {
      const pointerDispatching = pointerEvent !== undefined && pointerEvent.eventPhase !== Event.NONE;
      return currentDataIsUserInput && !pointerDispatching && !isMouseReport(data) ? "user" : "reply";
    },
    dispose: () => {
      userInputSubscription.dispose();
      dataSubscription.dispose();
      for (const eventName of POINTER_EVENTS) {
        pointerTarget.removeEventListener(eventName, recordPointerEvent, { capture: true });
      }
    },
  };
}

export type TypedTerminalInput = Readonly<{ kind: "keys" | "paste"; data: string }>;

/**
 * Sends one input of the operator's through the page. A page with no paste path of its own (the
 * starting agent) sends the paste bytes as keystrokes, as xterm would have; with no send path,
 * nothing is sent.
 */
export function deliverTerminalInput(
  typed: TypedTerminalInput,
  sendKeys: ((input: string, source?: TerminalDataSource) => boolean | void) | undefined,
  sendPaste: ((data: string) => boolean) | undefined,
): boolean {
  // xterm can finalize an empty composition; nothing was typed, so nothing is lost.
  if (typed.data.length === 0) {
    return true;
  }
  if (typed.kind === "paste" && sendPaste !== undefined) {
    return sendPaste(typed.data);
  }
  return sendKeys !== undefined && sendKeys(typed.data, "user") !== false;
}
