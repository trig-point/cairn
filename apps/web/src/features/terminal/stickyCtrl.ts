import { applyCtrlToTyped } from "./keyRow.ts";

/**
 * The key row's Ctrl. It is held from its tap until the operator's next input attempt, which it
 * modifies once. Two things do not consume it: an empty chunk, which xterm emits when a composition
 * finalizes with nothing in it, and the commit of a composition that was already open when Ctrl was
 * tapped, since the operator began typing that text before asking for Ctrl.
 */
export interface StickyCtrl {
  readonly isHeld: () => boolean;
  /** A tap on the Ctrl key: holds it, or lets it go when already held. */
  readonly toggle: () => void;
  readonly release: () => void;
  /** Text xterm reports the operator typed; returns what to send. */
  readonly applyToTyped: (typed: string) => string;
  /** Whether Ctrl was held for a key from the row. Lets it go. */
  readonly takeForRowKey: () => boolean;
  /** Whether the soft keyboard has a composition open. */
  readonly isComposing: () => boolean;
  readonly compositionStarted: () => void;
  readonly compositionEnded: () => void;
}

export function createStickyCtrl(onChange: (held: boolean) => void): StickyCtrl {
  let held = false;
  let composing = false;
  let openCompositionExempt = false;
  const release = (): void => {
    openCompositionExempt = false;
    if (held) {
      held = false;
      onChange(false);
    }
  };
  return {
    isHeld: () => held,
    toggle: () => {
      if (held) {
        release();
        return;
      }
      held = true;
      openCompositionExempt = composing;
      onChange(true);
    },
    release,
    applyToTyped: (typed) => {
      if (!held || typed.length === 0) {
        return typed;
      }
      if (openCompositionExempt) {
        openCompositionExempt = false;
        return typed;
      }
      release();
      return applyCtrlToTyped(typed);
    },
    takeForRowKey: () => {
      const wasHeld = held;
      release();
      return wasHeld;
    },
    isComposing: () => composing,
    compositionStarted: () => {
      composing = true;
      // A composition opened after the tap is the input Ctrl is waiting for.
      openCompositionExempt = false;
    },
    compositionEnded: () => {
      composing = false;
    },
  };
}
