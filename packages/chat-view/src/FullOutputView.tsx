import { createContext, type ComponentType } from "react";

import type { FullOutputState, TranscriptItem } from "./chatTypes.ts";

/** Draws the full-output control under one tool row. The app's reads the output; without one the row has no control. */
export const FullOutputSlotContext = createContext<ComponentType<{
  item: Extract<TranscriptItem, { kind: "tool" }>;
  sessionId: string;
}> | null>(null);

/** The control's look for each state, apart from the reader. */
export function FullOutputView({
  state,
  toolName,
  open = true,
  onAsk,
  onToggle,
}: {
  state: FullOutputState;
  toolName: string;
  open?: boolean;
  onAsk?: (() => void) | undefined;
  onToggle?: (() => void) | undefined;
}): React.JSX.Element {
  const control = "self-start border border-border-strong px-2 py-0.5 text-step--1 text-ink";
  switch (state.kind) {
    case "idle":
      return (
        <button className={control} data-chat-full-output="idle" onClick={onAsk} type="button">
          Show full output
        </button>
      );
    case "reading":
      return (
        <span className="text-step--1 text-ink-2" data-chat-full-output="reading" role="status">
          Reading full output
          {state.totalBytes === null ? "" : ` · ${state.bytesRead.toLocaleString()} of ${state.totalBytes.toLocaleString()} bytes`}
        </span>
      );
    case "unavailable":
      return (
        <p className="m-0 text-step--1 text-caution" data-chat-full-output="unavailable" role="status">
          Full output unavailable: {state.reason}.
        </p>
      );
    case "whole":
      return (
        <div className="flex flex-col gap-1" data-chat-full-output="whole">
          <button aria-expanded={open} className={control} onClick={onToggle} type="button">
            {open ? "Hide full output" : "Show full output"} · {state.totalBytes.toLocaleString()} bytes
          </button>
          {open ? (
            <div
              aria-label={`full output of ${toolName}`}
              className="m-0 max-h-96 overflow-auto whitespace-pre-wrap break-words border border-border bg-bg-sunk px-3 py-2 font-mono text-step--1 text-ink"
              data-chat-full-output-text
              role="region"
              tabIndex={0}
            >
              {state.text}
            </div>
          ) : null}
        </div>
      );
  }
}
