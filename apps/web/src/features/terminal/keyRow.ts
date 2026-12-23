/** The keys a phone's soft keyboard lacks, drawn in a row under the terminal on a touch screen. */
export type TerminalRowKey =
  | "escape"
  | "tab"
  | "shift-tab"
  | "ctrl"
  | "left"
  | "up"
  | "down"
  | "right"
  | "shift-left"
  | "shift-right"
  | "ctrl-x"
  | "ctrl-s"
  | "ctrl-c"
  | "ctrl-d"
  | "ctrl-u"
  | "ctrl-l"
  | "ctrl-r"
  | "enter";

export type TerminalRowKeyFace = Readonly<{ label: string; accessibleName: string; startsGroup: boolean }>;

export const TERMINAL_ROW_KEY_FACES: Readonly<Record<TerminalRowKey, TerminalRowKeyFace>> = {
  escape: { label: "Esc", accessibleName: "Esc", startsGroup: false },
  tab: { label: "Tab", accessibleName: "Tab", startsGroup: false },
  "shift-tab": { label: "⇧Tab", accessibleName: "Shift+Tab", startsGroup: false },
  ctrl: { label: "Ctrl", accessibleName: "Ctrl", startsGroup: false },
  left: { label: "←", accessibleName: "Left", startsGroup: true },
  up: { label: "↑", accessibleName: "Up", startsGroup: false },
  down: { label: "↓", accessibleName: "Down", startsGroup: false },
  right: { label: "→", accessibleName: "Right", startsGroup: false },
  "shift-left": { label: "⇧←", accessibleName: "Shift+Left", startsGroup: true },
  "shift-right": { label: "⇧→", accessibleName: "Shift+Right", startsGroup: false },
  "ctrl-x": { label: "^X", accessibleName: "Ctrl+X", startsGroup: true },
  "ctrl-s": { label: "^S", accessibleName: "Ctrl+S", startsGroup: false },
  "ctrl-c": { label: "^C", accessibleName: "Ctrl+C", startsGroup: true },
  "ctrl-d": { label: "^D", accessibleName: "Ctrl+D", startsGroup: false },
  "ctrl-u": { label: "^U", accessibleName: "Ctrl+U", startsGroup: true },
  "ctrl-l": { label: "^L", accessibleName: "Ctrl+L", startsGroup: false },
  "ctrl-r": { label: "^R", accessibleName: "Ctrl+R", startsGroup: false },
  enter: { label: "⏎", accessibleName: "Enter", startsGroup: false },
};

export const COMMON_TERMINAL_KEYS: readonly TerminalRowKey[] = [
  "escape",
  "tab",
  "ctrl",
  "left",
  "up",
  "down",
  "right",
  "ctrl-c",
  "ctrl-d",
  "ctrl-u",
  "ctrl-l",
  "ctrl-r",
  "enter",
];

// Dedicated harness keys keep these shortcuts reachable on a touch keyboard.
export const HARNESS_TERMINAL_KEYS = {
  claude: ["escape", "tab", "shift-tab", "ctrl", "left", "up", "down", "right", "ctrl-x", "ctrl-s", "ctrl-c", "ctrl-d", "ctrl-u", "ctrl-l", "ctrl-r", "enter"],
  codex: ["escape", "tab", "shift-tab", "ctrl", "left", "up", "down", "right", "shift-left", "shift-right", "ctrl-c", "ctrl-d", "ctrl-u", "ctrl-l", "ctrl-r", "enter"],
} as const satisfies Readonly<Record<string, readonly TerminalRowKey[]>>;

/** The row for an agent's harness; a harness with no checked set, or none recorded, gets the common row. */
export function terminalKeysForHarness(harness: string | undefined): readonly TerminalRowKey[] {
  if (harness !== undefined && Object.hasOwn(HARNESS_TERMINAL_KEYS, harness)) {
    return HARNESS_TERMINAL_KEYS[harness as keyof typeof HARNESS_TERMINAL_KEYS];
  }
  return COMMON_TERMINAL_KEYS;
}

const ESCAPE = "\u001b";

const ARROW_FINAL: Readonly<Record<"left" | "up" | "down" | "right", string>> = {
  left: "D",
  up: "A",
  down: "B",
  right: "C",
};

export type TerminalKeyModes = Readonly<{ applicationCursor: boolean; ctrl: boolean }>;

/**
 * Unmodified arrows follow xterm's cursor key mode; Ctrl uses CSI 1;5. Ctrl leaves Esc, Tab and
 * Shift+Tab unchanged and sends nothing itself. Enter, the other Ctrl keys, Shift-Left and
 * Shift-Right send fixed bytes and ignore a latched Ctrl.
 */
export function terminalKeySequence(key: TerminalRowKey | "shift-up" | "shift-down", modes: TerminalKeyModes): string {
  switch (key) {
    case "escape":
      return ESCAPE;
    case "tab":
      return "\t";
    case "shift-tab":
      return `${ESCAPE}[Z`;
    case "ctrl":
      return "";
    case "ctrl-c":
      return "\u0003";
    case "ctrl-x":
      return "\u0018";
    case "ctrl-s":
      return "\u0013";
    case "ctrl-d":
      return "\u0004";
    case "ctrl-u":
      return "\u0015";
    case "ctrl-l":
      return "\u000c";
    case "ctrl-r":
      return "\u0012";
    case "enter":
      return "\r";
    case "shift-left":
      return `${ESCAPE}[1;2D`;
    case "shift-right":
      return `${ESCAPE}[1;2C`;
    case "shift-up":
      return `${ESCAPE}[1;2A`;
    case "shift-down":
      return `${ESCAPE}[1;2B`;
    case "left":
    case "up":
    case "down":
    case "right": {
      const final = ARROW_FINAL[key];
      if (modes.ctrl) {
        return `${ESCAPE}[1;5${final}`;
      }
      return modes.applicationCursor ? `${ESCAPE}O${final}` : `${ESCAPE}[${final}`;
    }
  }
}

/**
 * xterm 6.0.0's Ctrl map for the printable non-letters a soft keyboard types, from
 * evaluateKeyboardEvent's default case: space, 3 to 8, [, \ and ] by key code, and @ and _ by
 * ev.key in its `ev.key && ev.ctrlKey` branch (Keyboard.ts L361 to L366).
 */
const TYPED_CTRL_PUNCTUATION: ReadonlyMap<string, string> = new Map([
  [" ", "\u0000"],
  ["@", "\u0000"],
  ["_", "\u001f"],
  ["[", ESCAPE],
  ["\\", "\u001c"],
  ["]", "\u001d"],
  ["3", ESCAPE],
  ["4", "\u001c"],
  ["5", "\u001d"],
  ["6", "\u001e"],
  ["7", "\u001f"],
  ["8", "\u007f"],
]);

const ASCII_LETTER = /^[A-Za-z]$/u;

/**
 * Applies a held Ctrl to text the soft keyboard typed. One ASCII letter becomes its control code,
 * in either case; anything xterm has no Ctrl form for, non-ASCII letters included, goes through unchanged.
 */
export function applyCtrlToTyped(typed: string): string {
  if (ASCII_LETTER.test(typed)) {
    return String.fromCharCode(typed.toUpperCase().charCodeAt(0) - 64);
  }
  return TYPED_CTRL_PUNCTUATION.get(typed) ?? typed;
}
