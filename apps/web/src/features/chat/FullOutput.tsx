import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import type { TranscriptItemReadRequest } from "./transport.ts";
import { useChatTranscriptTransport } from "./transport.ts";
import { createFullOutputReader, type FullOutputAvailability, type FullOutputReader, type FullOutputState } from "./fullOutput.ts";
import type { TranscriptItem } from "./merge.ts";

/** Where a chat's clipped calls are read from: the machine, the agent's vendor, and the pane's current session. */
export interface FullOutputScope {
  readonly nodeId: string;
  readonly vendor: TranscriptItemReadRequest["vendor"];
  readonly currentSessionId: string | null;
  readonly availability: FullOutputAvailability;
}

const FullOutputScopeContext = createContext<FullOutputScope | null>(null);

export function FullOutputScopeProvider({ value, children }: { value: FullOutputScope; children: ReactNode }): React.JSX.Element {
  return <FullOutputScopeContext.Provider value={value}>{children}</FullOutputScopeContext.Provider>;
}

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

/**
 * "Show full output" under a clipped tool row. Nothing is read until the operator asks; the whole
 * shows in its own scrolling box, and every other outcome says why it is unavailable.
 */
export function FullOutput({ item, sessionId }: { item: ToolItem; sessionId: string }): React.JSX.Element | null {
  const scope = useContext(FullOutputScopeContext);
  const transport = useChatTranscriptTransport();
  const readerRef = useRef<FullOutputReader | null>(null);
  const [state, setState] = useState<FullOutputState>({ kind: "idle" });
  const [open, setOpen] = useState(true);

  useEffect(() => () => {
    readerRef.current?.dispose();
    readerRef.current = null;
  }, []);

  if (scope === null || !item.clip.clipped || item.text === null) {
    return null;
  }

  const ask = (): void => {
    if (readerRef.current !== null) {
      return;
    }
    const readItem = transport.readTranscriptItem;
    const reader = createFullOutputReader({
      request: { nodeId: scope.nodeId, sessionId, vendor: scope.vendor, itemId: item.itemId },
      machine: scope.nodeId,
      availability: readItem === undefined
        ? { kind: "unavailable", reason: "this page has no way to read full output" }
        : scope.availability,
      currentSession: sessionId === scope.currentSessionId,
      readItem: readItem ?? (() => null),
      abandonRead: (requestId) => transport.store.abandon(requestId),
    });
    readerRef.current = reader;
    reader.subscribe(() => setState(reader.getState()));
    reader.start();
  };

  return <FullOutputView onAsk={ask} onToggle={() => setOpen((shown) => !shown)} open={open} state={state} toolName={item.toolName} />;
}

/** The control's look for each state, apart from the reader. */
function FullOutputView({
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
