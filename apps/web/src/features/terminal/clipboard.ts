const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

/**
 * The bytes a terminal sends for a paste. Line breaks become carriage returns, as a terminal sends
 * them; bracketed, the whole text is one paste, and markers inside it are dropped so the clipboard
 * cannot end the paste early. Undefined when there is nothing to send, blank text included unless kept.
 */
export function terminalPasteData(clipboardText: string, bracketed: boolean, keepBlank = false): string | undefined {
  const terminalText = clipboardText.replace(/\r\n|\n/g, "\r");
  if ((keepBlank ? terminalText : terminalText.trim()).length === 0) {
    return undefined;
  }
  if (!bracketed) {
    return terminalText;
  }
  const pasteBody = terminalText.split(BRACKETED_PASTE_START).join("").split(BRACKETED_PASTE_END).join("");
  return `${BRACKETED_PASTE_START}${pasteBody}${BRACKETED_PASTE_END}`;
}

type TerminalClipboardChord = "copy" | "paste";

type ChordKeyEvent = Pick<KeyboardEvent, "key" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey">;

/** Ctrl+Shift+C and Ctrl+Shift+V. Cmd+C and Cmd+V reach the browser's own copy and paste. */
function terminalClipboardChord(keyEvent: ChordKeyEvent): TerminalClipboardChord | undefined {
  if (!keyEvent.ctrlKey || !keyEvent.shiftKey || keyEvent.altKey || keyEvent.metaKey) {
    return undefined;
  }
  const key = keyEvent.key.toLowerCase();
  if (key === "c") {
    return "copy";
  }
  return key === "v" ? "paste" : undefined;
}

type TerminalNamedKey = "ctrl+enter";

/** Ctrl+Enter, which xterm would send as a plain Enter; Claude Code reads it as send now. */
function terminalNamedKey(keyEvent: ChordKeyEvent): TerminalNamedKey | undefined {
  const plainCtrl = keyEvent.ctrlKey && !keyEvent.shiftKey && !keyEvent.altKey && !keyEvent.metaKey;
  return plainCtrl && keyEvent.key === "Enter" ? "ctrl+enter" : undefined;
}

interface TerminalClipboardTerminal {
  getSelection(): string;
  attachCustomKeyEventHandler(handler: (keyEvent: KeyboardEvent) => boolean): void;
}

export interface TerminalClipboardAccess {
  readText(): Promise<string>;
  writeText(text: string): Promise<void>;
}

export interface TerminalClipboardOptions {
  /** The element around xterm; a paste anywhere inside it lands here first. */
  readonly host: EventTarget;
  readonly terminal: TerminalClipboardTerminal;
  readonly clipboard: TerminalClipboardAccess;
  readonly bracketed: () => boolean;
  readonly canStartPaste?: () => boolean;
  /** A plain shell gets spaces and line breaks as they are. */
  readonly keepBlank?: boolean;
  /** Returns false when the page sends pastes some other way, which leaves the paste to xterm. */
  readonly onPaste: (data: string) => boolean;
  /** A paste chord whose clipboard read was refused. */
  readonly onPasteFailed?: () => void;
  /** Without it, xterm handles these keys itself. */
  readonly onNamedKey?: (key: TerminalNamedKey) => void;
  readonly reportDiagnostic: (message: string) => void;
}

export interface TerminalClipboardBinding {
  dispose(): void;
}

function clipboardEventText(pasteEvent: Event): string | undefined {
  const clipboardData = (pasteEvent as Event & { readonly clipboardData?: DataTransfer | null }).clipboardData;
  return clipboardData?.getData("text/plain");
}

/**
 * Sends a paste as one write instead of xterm's keystroke path, and gives the Ctrl+Shift chords
 * copy and paste. The paste listener captures on the host so it runs before xterm's own.
 */
export function bindTerminalClipboard(options: TerminalClipboardOptions): TerminalClipboardBinding {
  let disposed = false;
  const deliverPaste = (clipboardText: string): boolean => {
    const pasteData = terminalPasteData(clipboardText, options.bracketed(), options.keepBlank);
    return pasteData === undefined || options.onPaste(pasteData);
  };
  const handlePaste = (pasteEvent: Event): void => {
    const clipboardText = clipboardEventText(pasteEvent);
    if (clipboardText === undefined || !deliverPaste(clipboardText)) {
      return;
    }
    pasteEvent.preventDefault();
    pasteEvent.stopPropagation();
  };
  options.host.addEventListener("paste", handlePaste, { capture: true });
  // xterm keeps one custom key handler, so named keys share it with clipboard chords.
  options.terminal.attachCustomKeyEventHandler((keyEvent) => {
    const namedKey = terminalNamedKey(keyEvent);
    if (namedKey !== undefined && options.onNamedKey !== undefined) {
      if (keyEvent.type === "keydown" && !disposed) {
        keyEvent.preventDefault();
        options.onNamedKey(namedKey);
      }
      return false;
    }
    const chord = terminalClipboardChord(keyEvent);
    if (chord === undefined) {
      return true;
    }
    if (keyEvent.type !== "keydown" || disposed) {
      return false;
    }
    // Without this, the browser opens its inspector on Ctrl+Shift+C.
    keyEvent.preventDefault();
    if (chord === "copy") {
      const selection = options.terminal.getSelection();
      if (selection.length > 0) {
        options.clipboard.writeText(selection).catch((failure: unknown) => {
          options.reportDiagnostic(`Terminal copy failed: ${String(failure)}`);
        });
      }
      return false;
    }
    if (options.canStartPaste?.() === false) return false;
    options.clipboard.readText().then(
      (clipboardText) => {
        if (!disposed) {
          deliverPaste(clipboardText);
        }
      },
      (failure: unknown) => {
        options.reportDiagnostic(`Terminal paste failed: ${String(failure)}`);
        options.onPasteFailed?.();
      },
    );
    return false;
  });
  return {
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      options.host.removeEventListener("paste", handlePaste, { capture: true });
    },
  };
}
