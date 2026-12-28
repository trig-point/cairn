import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import type { TranscriptItem } from "@cairn/chat-view/chatTypes";
import { FullOutputSlotContext, FullOutputView } from "@cairn/chat-view/FullOutputView";

import type { TranscriptItemReadRequest } from "./transport.ts";
import { useChatTranscriptTransport } from "./transport.ts";
import { createFullOutputReader, type FullOutputAvailability, type FullOutputReader, type FullOutputState } from "./fullOutput.ts";

/** Where a chat's clipped calls are read from: the machine, the agent's vendor, and the pane's current session. */
export interface FullOutputScope {
  readonly nodeId: string;
  readonly vendor: TranscriptItemReadRequest["vendor"];
  readonly currentSessionId: string | null;
  readonly availability: FullOutputAvailability;
}

const FullOutputScopeContext = createContext<FullOutputScope | null>(null);

export function FullOutputScopeProvider({ value, children }: { value: FullOutputScope; children: ReactNode }): React.JSX.Element {
  return (
    <FullOutputScopeContext.Provider value={value}>
      <FullOutputSlotContext.Provider value={FullOutput}>{children}</FullOutputSlotContext.Provider>
    </FullOutputScopeContext.Provider>
  );
}

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

/**
 * "Show full output" under a clipped tool row. Nothing is read until the operator asks; the whole
 * shows in its own scrolling box, and every other outcome says why it is unavailable.
 */
function FullOutput({ item, sessionId }: { item: ToolItem; sessionId: string }): React.JSX.Element | null {
  const scope = useContext(FullOutputScopeContext);
  const transport = useChatTranscriptTransport();
  const readerRef = useRef<FullOutputReader | null>(null);
  const [state, setState] = useState<FullOutputState>({ kind: "idle" });
  const [open, setOpen] = useState(true);

  useEffect(() => () => {
    readerRef.current?.dispose();
    readerRef.current = null;
  }, []);

  if (scope === null || !item.clip.clipped || item.text === null || item.noFullOutput) {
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
