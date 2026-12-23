import assert from "node:assert/strict";
import test from "node:test";

import { viewportResizeListeners } from "../src/features/terminal/adapter.ts";
import { createStickyCtrl } from "../src/features/terminal/stickyCtrl.ts";
import {
  COMMON_TERMINAL_KEYS,
  HARNESS_TERMINAL_KEYS,
  applyCtrlToTyped,
  terminalKeySequence,
  terminalKeysForHarness,
  type TerminalRowKey,
} from "../src/features/terminal/keyRow.ts";

const ESC = "\u001b";

// Written from xterm 6.0.0's evaluateKeyboardEvent, not from keyRow.ts.
const NORMAL_MODE: Readonly<Record<TerminalRowKey, string>> = {
  escape: ESC,
  tab: "\t",
  "shift-tab": `${ESC}[Z`,
  ctrl: "",
  left: `${ESC}[D`,
  up: `${ESC}[A`,
  down: `${ESC}[B`,
  right: `${ESC}[C`,
  "shift-left": `${ESC}[1;2D`,
  "shift-right": `${ESC}[1;2C`,
  "ctrl-x": "\u0018",
  "ctrl-s": "\u0013",
  "ctrl-c": "\u0003",
  "ctrl-d": "\u0004",
  "ctrl-u": "\u0015",
  "ctrl-l": "\u000c",
  "ctrl-r": "\u0012",
  enter: "\r",
};

void test("each key sends the bytes xterm sends in normal cursor mode", () => {
  for (const [key, expected] of Object.entries(NORMAL_MODE)) {
    assert.equal(terminalKeySequence(key as TerminalRowKey, { applicationCursor: false, ctrl: false }), expected, key);
  }
});

void test("arrows send SS3 in application cursor mode and the other keys do not change", () => {
  const applicationMode: Readonly<Record<TerminalRowKey, string>> = {
    ...NORMAL_MODE,
    left: `${ESC}OD`,
    up: `${ESC}OA`,
    down: `${ESC}OB`,
    right: `${ESC}OC`,
  };
  for (const [key, expected] of Object.entries(applicationMode)) {
    assert.equal(terminalKeySequence(key as TerminalRowKey, { applicationCursor: true, ctrl: false }), expected, key);
  }
});

void test("a held Ctrl sends CSI 1;5 arrows in either cursor mode and leaves Esc, Tab, Shift+Tab, ^C, ^X, ^S, Shift-Left and Shift-Right alone", () => {
  const withCtrl: Readonly<Record<TerminalRowKey, string>> = {
    ...NORMAL_MODE,
    left: `${ESC}[1;5D`,
    up: `${ESC}[1;5A`,
    down: `${ESC}[1;5B`,
    right: `${ESC}[1;5C`,
  };
  for (const applicationCursor of [false, true]) {
    for (const [key, expected] of Object.entries(withCtrl)) {
      assert.equal(terminalKeySequence(key as TerminalRowKey, { applicationCursor, ctrl: true }), expected, `${key} ${String(applicationCursor)}`);
    }
  }
});

void test("a held Ctrl leaves non-ASCII letters alone, even ones whose upper case is ASCII", () => {
  for (const letter of ["ß", "ſ", "ı", "ﬀ", "Ä", "ж"]) {
    assert.equal(applyCtrlToTyped(letter), letter, letter);
  }
});

// Each lower-case letter's control code, written out; upper case maps the same.
const LETTER_CONTROL_CODES: readonly (readonly [string, string])[] = [
  ["a", "\u0001"],
  ["b", "\u0002"],
  ["c", "\u0003"],
  ["d", "\u0004"],
  ["e", "\u0005"],
  ["f", "\u0006"],
  ["g", "\u0007"],
  ["h", "\u0008"],
  ["i", "\u0009"],
  ["j", "\u000a"],
  ["k", "\u000b"],
  ["l", "\u000c"],
  ["m", "\u000d"],
  ["n", "\u000e"],
  ["o", "\u000f"],
  ["p", "\u0010"],
  ["q", "\u0011"],
  ["r", "\u0012"],
  ["s", "\u0013"],
  ["t", "\u0014"],
  ["u", "\u0015"],
  ["v", "\u0016"],
  ["w", "\u0017"],
  ["x", "\u0018"],
  ["y", "\u0019"],
  ["z", "\u001a"],
];

// Read from xterm 6.0.0's evaluateKeyboardEvent (lib/xterm.mjs), not from keyRow.ts.
const PUNCTUATION_CONTROL_CODES: readonly (readonly [string, string])[] = [
  [" ", "\u0000"],
  ["@", "\u0000"],
  ["[", "\u001b"],
  ["\\", "\u001c"],
  ["]", "\u001d"],
  ["_", "\u001f"],
  ["3", "\u001b"],
  ["4", "\u001c"],
  ["5", "\u001d"],
  ["6", "\u001e"],
  ["7", "\u001f"],
  ["8", "\u007f"],
];

void test("a held Ctrl maps all 52 ASCII letters and the twelve punctuation keys, and every other printable ASCII character passes through", () => {
  const expected = new Map<string, string>(PUNCTUATION_CONTROL_CODES);
  for (const [letter, controlCode] of LETTER_CONTROL_CODES) {
    expected.set(letter, controlCode);
    expected.set(letter.toUpperCase(), controlCode);
  }
  assert.equal(expected.size, 64);
  for (let codePoint = 0x20; codePoint <= 0x7e; codePoint += 1) {
    const typed = String.fromCharCode(codePoint);
    assert.equal(applyCtrlToTyped(typed), expected.get(typed) ?? typed, JSON.stringify(typed));
  }
});

void test("the Ctrl latch: held from its tap until the next input, which it modifies once", () => {
  const changes: boolean[] = [];
  const stickyCtrl = createStickyCtrl((held) => changes.push(held));
  assert.equal(stickyCtrl.applyToTyped("c"), "c");
  stickyCtrl.toggle();
  assert.equal(stickyCtrl.isHeld(), true);
  assert.equal(stickyCtrl.applyToTyped("c"), "\u0003");
  assert.equal(stickyCtrl.isHeld(), false);
  assert.equal(stickyCtrl.applyToTyped("c"), "c");
  stickyCtrl.toggle();
  stickyCtrl.toggle();
  assert.equal(stickyCtrl.isHeld(), false, "a second tap lets go");
  stickyCtrl.toggle();
  assert.equal(stickyCtrl.takeForRowKey(), true);
  assert.equal(stickyCtrl.takeForRowKey(), false);
  assert.deepEqual(changes, [true, false, true, false, true, false]);
});

void test("the harness key table holds exactly the checked Claude and Codex sets", () => {
  const requiredSets: Readonly<Record<string, readonly string[]>> = {
    claude: ["escape", "tab", "shift-tab", "ctrl", "left", "up", "down", "right", "ctrl-x", "ctrl-s", "ctrl-c", "ctrl-d", "ctrl-u", "ctrl-l", "ctrl-r", "enter"],
    codex: ["escape", "tab", "shift-tab", "ctrl", "left", "up", "down", "right", "shift-left", "shift-right", "ctrl-c", "ctrl-d", "ctrl-u", "ctrl-l", "ctrl-r", "enter"],
  };
  assert.deepEqual(Object.keys(HARNESS_TERMINAL_KEYS).sort(), Object.keys(requiredSets).sort());
  for (const [harness, keys] of Object.entries(requiredSets)) {
    assert.deepEqual([...HARNESS_TERMINAL_KEYS[harness as keyof typeof HARNESS_TERMINAL_KEYS]], keys, harness);
  }
  assert.deepEqual([...COMMON_TERMINAL_KEYS], ["escape", "tab", "ctrl", "left", "up", "down", "right", "ctrl-c", "ctrl-d", "ctrl-u", "ctrl-l", "ctrl-r", "enter"]);
});

void test("a harness without a checked set, or none recorded, gets the common row", () => {
  for (const harness of [undefined, "unknown", "opencode", "grok", "muse", "", "toString", "__proto__", "Claude"]) {
    assert.deepEqual(terminalKeysForHarness(harness), COMMON_TERMINAL_KEYS, String(harness));
  }
  assert.ok(terminalKeysForHarness("claude").includes("shift-tab"));
  assert.ok(terminalKeysForHarness("codex").includes("shift-tab"));
});

class RecordingTarget {
  readonly listeners = new Set<() => void>();
  addEventListener(type: string, listener: () => void): void {
    assert.equal(type, "resize");
    this.listeners.add(listener);
  }
  removeEventListener(type: string, listener: () => void): void {
    assert.equal(type, "resize");
    this.listeners.delete(listener);
  }
}

void test("a visual viewport resize, as when the soft keyboard opens or closes, reaches the fit listener", () => {
  const visualViewport = new RecordingTarget();
  const view = Object.assign(new RecordingTarget(), { visualViewport });
  const listeners = viewportResizeListeners(view);
  const listener = (): void => undefined;
  listeners.addResizeListener(listener);
  assert.ok(view.listeners.has(listener));
  assert.ok(visualViewport.listeners.has(listener));
  listeners.removeResizeListener(listener);
  assert.equal(view.listeners.size, 0);
  assert.equal(visualViewport.listeners.size, 0);
});
