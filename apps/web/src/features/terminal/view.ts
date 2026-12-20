import { createElement, type JSX, type KeyboardEventHandler, type PointerEvent, type Ref } from "react";

import { TERMINAL_ROW_KEY_FACES, type TerminalRowKey } from "./keyRow.ts";
import type { PaneFrameEpochReason } from "./reducer.ts";
import type { PaneConnectionState } from "./state-machine.ts";
import type { PaneGrid } from "./watcher-text-fit.ts";

export interface TerminalPaneContentProps {
  readonly frameState: PaneConnectionState;
  readonly epochReason: PaneFrameEpochReason | undefined;
  readonly terminalHostRef: Ref<HTMLDivElement>;
  readonly onTerminalKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  /**
   * The pane this browser does not hold, whose grid the text is fitted to. Its scrollbar width stays
   * reserved, so a grid sized to the host cannot change the host's width and trigger another fit.
   */
  readonly fittedPane?: PaneGrid | undefined;
  /** Present while the viewer reads scrollback; shows the control that returns to live output. */
  readonly onBackToLive?: (() => void) | undefined;
  /** What the history above could not cover, drawn while the viewer is at its top. */
  readonly scrollbackLabel?: string | undefined;
  readonly noticesApart?: boolean | undefined;
  /** Present on a touch screen: the keys its soft keyboard lacks, drawn under the terminal. */
  readonly keyRow?: TerminalKeyRowProps | undefined;
}

export interface TerminalKeyRowProps {
  readonly keys: readonly TerminalRowKey[];
  readonly ctrlHeld: boolean;
  readonly onKey: (key: TerminalRowKey) => void;
  /** The phone's row below the composer keeps every key 44 px wide and scrolls sideways when they do not fit. */
  readonly scrolls?: boolean;
}

// Taking focus would close the soft keyboard; the key is still clicked.
const keepFocusWhereItIs = (pointerEvent: PointerEvent<HTMLButtonElement>): void => {
  pointerEvent.preventDefault();
};

/** The touch key row. The phone draws it under the composer; wider screens draw it under the terminal. */
export function TerminalKeyRow({ keys, ctrlHeld, onKey, scrolls = false }: TerminalKeyRowProps): JSX.Element {
  return createElement(
    "div",
    {
      role: "toolbar",
      "aria-label": "Terminal keys",
      className: scrolls
        ? "flex gap-1 overflow-x-auto border-t border-border bg-surface px-2 py-1"
        : "flex gap-1 border-t border-border bg-surface px-2 py-1",
      "data-terminal-key-row": true,
    },
    ...keys.map((key) => {
      const face = TERMINAL_ROW_KEY_FACES[key];
      const held = key === "ctrl" && ctrlHeld;
      return createElement(
        "button",
        {
          key,
          type: "button",
          className: [
            scrolls
              ? "inline-flex min-h-[44px] min-w-[44px] flex-1 shrink-0 items-center justify-center !p-0 !font-mono !text-step-0"
              : "inline-flex min-h-[44px] min-w-0 flex-1 items-center justify-center !p-0 !font-mono !text-step-0 pointer-coarse:min-w-[44px]",
            held ? "!border-accent !bg-accent !font-semibold !text-surface" : "!border-border-strong !bg-bg !text-ink",
            face.startsGroup ? "ml-1" : "",
          ].join(" ").trim(),
          "aria-label": face.accessibleName,
          ...(key === "ctrl" ? { "aria-pressed": ctrlHeld } : {}),
          "data-terminal-key": key,
          onPointerDown: keepFocusWhereItIs,
          onMouseDown: keepFocusWhereItIs,
          onClick: () => onKey(key),
        },
        face.label,
      );
    }),
  );
}

export function TerminalPaneContent({
  frameState,
  epochReason: resetReason,
  terminalHostRef,
  onTerminalKeyDown,
  fittedPane,
  onBackToLive,
  scrollbackLabel,
  noticesApart = false,
  keyRow,
}: TerminalPaneContentProps): JSX.Element {
  const epochReason = noticesApart ? undefined : resetReason;
  const epochReasonElement = createElement(
    "p",
    {
      className: "font-mono text-step--1 text-caution",
      ...(epochReason === undefined ? { "aria-hidden": true } : { "data-epoch-reason": epochReason }),
    },
    epochReason === undefined ? null : `screen reset: ${epochReason}`,
  );
  return createElement(
    "div",
    {
      className: [
        "relative grid h-full min-h-0",
        keyRow === undefined ? "grid-rows-[auto_minmax(0,1fr)]" : "grid-rows-[auto_minmax(0,1fr)_auto]",
        epochReason === undefined ? "" : "gap-1",
      ].join(" ").trim(),
    },
    epochReasonElement,
    createElement("div", {
      ref: terminalHostRef,
      "aria-label": "Terminal output",
      className: "min-h-0 overflow-auto bg-term-bg",
      style: { scrollbarGutter: "stable" },
      "data-terminal-state": frameState,
      onKeyDown: onTerminalKeyDown,
      ...(fittedPane === undefined ? {} : {
        "data-terminal-text-fitted": `${String(fittedPane.columns)}x${String(fittedPane.rows)}`,
      }),
    }),
    // Placed in the terminal's grid area but out of flow, so showing it never refits the pane.
    noticesApart || scrollbackLabel === undefined
      ? null
      : createElement(
          "p",
          {
            className: "absolute col-start-1 row-start-2 top-0 right-4 left-0 z-20 m-0 border-b border-border bg-surface px-2 py-0.5 text-step--1 leading-none text-ink-2",
            "data-terminal-scrollback-label": true,
            role: "status",
          },
          scrollbackLabel,
        ),
    // Laid over the terminal's own grid area, out of flow, so showing it never refits the pane or covers the key row.
    onBackToLive === undefined
      ? null
      : createElement(
          "button",
          {
            type: "button",
            className: "absolute col-start-1 row-start-2 row-end-3 right-4 bottom-2 z-20 border border-border-strong bg-surface px-2 py-1 text-step--1 text-ink",
            "data-terminal-back-to-live": true,
            onClick: onBackToLive,
          },
          "Back to live",
        ),
    keyRow === undefined
      ? null
      : createElement("div", { className: "col-start-1 row-start-3" }, createElement(TerminalKeyRow, keyRow)),
  );
}
