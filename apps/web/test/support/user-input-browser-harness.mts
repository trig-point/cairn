import { Terminal } from "@xterm/xterm";

import { isMouseReport, trackUserInput } from "../../src/features/terminal/userInput.ts";

export type ObservedData = Readonly<{ data: string; userInput: boolean }>;

export interface UserInputHarness {
  readonly observed: ObservedData[];
  readonly write: (text: string) => void;
  /** An input method composes text and Enter (keyCode 13) arrives before compositionend. */
  readonly composeThenEnter: (composed: string) => Promise<void>;
  /** An input method commits text, then the pane's cursor reply lands before xterm sends it. */
  readonly commitThenReply: (committed: string, reply: string) => void;
  /** A touch keyboard inserts text with no key event, as a phone's does. */
  readonly touchInsert: (text: string) => void;
  /** xterm's own paste path, as its paste handler calls it. */
  readonly paste: (text: string) => void;
  /** The pane turns on mouse tracking with SGR reports, as a full-screen program does. */
  readonly enableMouseTracking: () => Promise<void>;
  /** The pane switches to the alternate screen with no mouse tracking, as a pager does; a wheel then sends arrows. */
  readonly enterAlternateScreen: () => Promise<void>;
  readonly isMouseReport: (data: string) => boolean;
}

function keyDown(textarea: HTMLTextAreaElement, key: string, keyCode: number): void {
  const keyEvent = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key });
  // Chromium leaves keyCode 0 on a constructed event; xterm's composition check reads it.
  Object.defineProperty(keyEvent, "keyCode", { value: keyCode });
  Object.defineProperty(keyEvent, "which", { value: keyCode });
  textarea.dispatchEvent(keyEvent);
}

/** A real xterm on the page, with every data event classified the way the terminal pane does. */
export function mountUserInput(): UserInputHarness {
  const host = document.createElement("div");
  document.body.append(host);
  const terminal = new Terminal();
  terminal.open(host);
  const tracker = trackUserInput(terminal);
  const observed: ObservedData[] = [];
  terminal.onData((data) => observed.push({ data, userInput: tracker.sourceOf(data) === "user" }));
  terminal.focus();
  const textarea = host.querySelector("textarea");
  if (textarea === null) {
    throw new Error("xterm rendered no input textarea");
  }
  return {
    observed,
    write: (text) => terminal.write(text),
    composeThenEnter: async (composed) => {
      textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
      textarea.value += composed;
      textarea.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: composed }));
      // xterm records where the composition ends in a deferred step of its own; let it run.
      await new Promise((resolve) => setTimeout(resolve, 0));
      keyDown(textarea, "Enter", 13);
    },
    commitThenReply: (committed, reply) => {
      textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
      textarea.value += committed;
      textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: committed }));
      // xterm reads the committed text a tick later; this reply arrives first.
      terminal.input(reply, false);
    },
    touchInsert: (text) => {
      textarea.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
    },
    paste: (text) => terminal.paste(text),
    enableMouseTracking: () => new Promise<void>((resolve) => {
      terminal.write("\u001b[?1000h\u001b[?1006h", resolve);
    }),
    enterAlternateScreen: () => new Promise<void>((resolve) => {
      terminal.write("\u001b[?1049h", resolve);
    }),
    isMouseReport,
  };
}
