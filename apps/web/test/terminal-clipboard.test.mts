import assert from "node:assert/strict";
import test from "node:test";

import {
  bindTerminalClipboard,
  terminalPasteData,
  type TerminalClipboardAccess,
} from "../src/features/terminal/clipboard.ts";

const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";

void test("a multi-line paste is one bracketed paste when the pane takes bracketed paste", () => {
  assert.equal(
    terminalPasteData("first line\nsecond line\r\nthird line", true),
    `${pasteStart}first line\rsecond line\rthird line${pasteEnd}`,
  );
});

void test("a paste is the plain text, line breaks as carriage returns, when bracketed paste is off", () => {
  assert.equal(terminalPasteData("first line\nsecond line", false), "first line\rsecond line");
  assert.equal(terminalPasteData("one line", false), "one line");
  assert.equal(terminalPasteData(" \n", false), undefined);
  assert.equal(terminalPasteData(" \n", false, true), " \r");
});

void test("a pasted end marker cannot close the bracketed paste early", () => {
  assert.equal(
    terminalPasteData(`before${pasteEnd}\x1b[Aafter${pasteStart}`, true),
    `${pasteStart}before\x1b[Aafter${pasteEnd}`,
  );
});

interface ClipboardHarness {
  readonly host: EventTarget;
  readonly pastes: string[];
  readonly written: string[];
  readonly diagnostics: string[];
  readonly namedKeys: string[];
  readonly pressKey: (key: string, modifiers?: { ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; metaKey?: boolean }) => { forwarded: boolean; defaultPrevented: boolean };
  readonly dispatchPaste: (text: string, files?: readonly File[]) => Event;
  readonly dispose: () => void;
}

function createClipboardHarness(options: {
  readonly selection?: string;
  readonly clipboardText?: Promise<string>;
  readonly canStartPaste?: () => boolean;
  readonly bracketed?: boolean;
  readonly sendsPastes?: boolean;
  readonly onPasteDelivered?: () => void;
}): ClipboardHarness {
  const host = new EventTarget();
  const pastes: string[] = [];
  const written: string[] = [];
  const diagnostics: string[] = [];
  const namedKeys: string[] = [];
  let keyHandler: ((keyEvent: KeyboardEvent) => boolean) | undefined;
  const clipboard: TerminalClipboardAccess = {
    readText: () => options.clipboardText ?? Promise.resolve(""),
    writeText: (text) => {
      written.push(text);
      return Promise.resolve();
    },
  };
  const binding = bindTerminalClipboard({
    host,
    terminal: {
      getSelection: () => options.selection ?? "",
      attachCustomKeyEventHandler: (handler) => {
        keyHandler = handler;
      },
    },
    clipboard,
    ...(options.canStartPaste === undefined ? {} : { canStartPaste: options.canStartPaste }),
    bracketed: () => options.bracketed ?? true,
    onPaste: (data) => {
      if (options.sendsPastes === false) {
        return false;
      }
      pastes.push(data);
      options.onPasteDelivered?.();
      return true;
    },
    onNamedKey: (key) => namedKeys.push(key),
    reportDiagnostic: (message) => diagnostics.push(message),
  });
  return {
    host,
    pastes,
    written,
    diagnostics,
    namedKeys,
    pressKey: (key, modifiers = {}) => {
      let defaultPrevented = false;
      const keyEvent = {
        type: "keydown",
        key,
        ctrlKey: modifiers.ctrlKey ?? false,
        shiftKey: modifiers.shiftKey ?? false,
        altKey: modifiers.altKey ?? false,
        metaKey: modifiers.metaKey ?? false,
        preventDefault: () => {
          defaultPrevented = true;
        },
      } as unknown as KeyboardEvent;
      if (keyHandler === undefined) {
        throw new Error("no key handler was attached");
      }
      return { forwarded: keyHandler(keyEvent), defaultPrevented };
    },
    dispatchPaste: (text, files = []) => {
      const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvent, "clipboardData", {
        value: { files, getData: (format: string) => (format === "text/plain" ? text : "") },
      });
      host.dispatchEvent(pasteEvent);
      return pasteEvent;
    },
    dispose: () => binding.dispose(),
  };
}

void test("a paste event on the terminal sends one bracketed paste and stops xterm's own handling", () => {
  const harness = createClipboardHarness({});
  const pasteEvent = harness.dispatchPaste("answer one\nanswer two");
  assert.deepEqual(harness.pastes, [`${pasteStart}answer one\ranswer two${pasteEnd}`]);
  assert.equal(pasteEvent.defaultPrevented, true);
});

void test("a plain terminal sends text from a mixed clipboard and ignores an image on its own", () => {
  const harness = createClipboardHarness({});
  const image = new File(["image bytes"], "example.png", { type: "image/png" });
  harness.dispatchPaste("", [image]);
  assert.deepEqual(harness.pastes, []);
  harness.dispatchPaste("keep this", [image]);
  assert.deepEqual(harness.pastes, [`${pasteStart}keep this${pasteEnd}`]);
});

void test("Ctrl+Shift+C copies the selection and keeps the chord from xterm and the browser", () => {
  const harness = createClipboardHarness({ selection: "selected text" });
  assert.deepEqual(harness.pressKey("C", { ctrlKey: true, shiftKey: true }), { forwarded: false, defaultPrevented: true });
  assert.deepEqual(harness.written, ["selected text"]);
});

void test("Ctrl+Shift+V reads the clipboard and sends it as one paste", async () => {
  let pasteDelivered: () => void = () => undefined;
  const delivered = new Promise<void>((resolvePromise) => {
    pasteDelivered = resolvePromise;
  });
  const harness = createClipboardHarness({
    clipboardText: Promise.resolve("line one\nline two"),
    onPasteDelivered: () => pasteDelivered(),
  });
  assert.deepEqual(harness.pressKey("V", { ctrlKey: true, shiftKey: true }), { forwarded: false, defaultPrevented: true });
  await delivered;
  assert.deepEqual(harness.pastes, [`${pasteStart}line one\rline two${pasteEnd}`]);
});

void test("a paste begun while paused is dropped after input resumes", async () => {
  let inputPaused = true;
  const clipboard = Promise.withResolvers<string>();
  const harness = createClipboardHarness({ clipboardText: clipboard.promise, canStartPaste: () => !inputPaused });
  harness.pressKey("V", { ctrlKey: true, shiftKey: true });
  inputPaused = false;
  clipboard.resolve("typed during pause");
  await clipboard.promise;
  assert.deepEqual(harness.pastes, []);
});

void test("a refused clipboard read is reported, not dropped silently", async () => {
  const refusal = Promise.reject(new Error("read denied"));
  const harness = createClipboardHarness({ clipboardText: refusal });
  harness.pressKey("V", { ctrlKey: true, shiftKey: true });
  await refusal.catch(() => undefined);
  await Promise.resolve();
  assert.deepEqual(harness.pastes, []);
  assert.deepEqual(harness.diagnostics, ["Terminal paste failed: Error: read denied"]);
});

void test("other keys, Ctrl+C among them, still reach xterm", () => {
  const harness = createClipboardHarness({ selection: "selected text" });
  assert.deepEqual(harness.pressKey("c", { ctrlKey: true }), { forwarded: true, defaultPrevented: false });
  assert.deepEqual(harness.pressKey("a"), { forwarded: true, defaultPrevented: false });
  assert.deepEqual(harness.written, []);
});

void test("Ctrl+Enter in the terminal sends the named key ctrl+enter instead of xterm's carriage return", () => {
  const harness = createClipboardHarness({});

  const outcome = harness.pressKey("Enter", { ctrlKey: true });

  assert.deepEqual(harness.namedKeys, ["ctrl+enter"]);
  assert.deepEqual(outcome, { forwarded: false, defaultPrevented: true });
});

void test("plain Enter and other Enter chords stay with xterm, which sends a carriage return", () => {
  const harness = createClipboardHarness({});

  const outcomes = [
    harness.pressKey("Enter"),
    harness.pressKey("Enter", { ctrlKey: true, shiftKey: true }),
    harness.pressKey("Enter", { altKey: true }),
    harness.pressKey("Enter", { metaKey: true }),
  ];

  assert.deepEqual(harness.namedKeys, []);
  assert.ok(outcomes.every((outcome) => outcome.forwarded && !outcome.defaultPrevented));
});
