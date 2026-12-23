import type { StickyCtrl } from "./stickyCtrl.ts";

/**
 * Keeps a word the soft keyboard is still composing ahead of a key from the row. xterm holds such a
 * word back, so the row takes it from the text field itself and then empties the field, which leaves
 * xterm nothing to send again, whether or not the keyboard then ends its composition.
 */
export interface ComposedInput {
  /** Sends the open composition's word, then the key, then ends the keyboard's composition. */
  readonly sendBeforeKey: (sendWord: (word: string) => void, sendKey: () => void) => void;
  readonly dispose: () => void;
}

export const NO_COMPOSED_INPUT: ComposedInput = {
  sendBeforeKey: (_sendWord, sendKey) => sendKey(),
  dispose: () => undefined,
};

export function trackComposedInput(textarea: HTMLTextAreaElement | undefined, stickyCtrl: StickyCtrl): ComposedInput {
  if (textarea === undefined) {
    return NO_COMPOSED_INPUT;
  }
  // Where the open composition's word begins in the field; the field may hold earlier text.
  let wordStart: number | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  const handleStart = (): void => {
    clearTimeout(settle);
    wordStart = textarea.value.length;
    stickyCtrl.compositionStarted();
  };
  const handleEnd = (): void => {
    stickyCtrl.compositionEnded();
    // xterm sends an ended word from a timer it set first, so the word stays ours until that ran.
    settle = setTimeout(() => {
      wordStart = undefined;
    }, 0);
  };
  textarea.addEventListener("compositionstart", handleStart);
  textarea.addEventListener("compositionend", handleEnd);
  return {
    sendBeforeKey: (sendWord, sendKey) => {
      if (wordStart === undefined) {
        sendKey();
        return;
      }
      clearTimeout(settle);
      const word = textarea.value.slice(wordStart);
      wordStart = undefined;
      textarea.value = "";
      if (word.length > 0) {
        sendWord(word);
      }
      stickyCtrl.compositionEnded();
      sendKey();
      // Only leaving the field closes the keyboard's side; a tap's gesture keeps the keyboard up.
      if (textarea.ownerDocument.activeElement === textarea) {
        textarea.blur();
        textarea.focus();
      }
    },
    dispose: () => {
      clearTimeout(settle);
      textarea.removeEventListener("compositionstart", handleStart);
      textarea.removeEventListener("compositionend", handleEnd);
    },
  };
}
