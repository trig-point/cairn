import type { AgentCompactRequestMessage } from "@cairn/contract";
import type { CancelReply } from "../cancelWaiting.ts";
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import type { EncodedPromptAttachment, InputLineRows, PromptDeliveryWay } from "@cairn/contract";
import {
  SendStateStore,
  type SendRecord,
} from "../state.ts";
import {
  KeyboardStateStore,
  type KeyboardDeliveryListener,
  type KeyboardSessionKey,
} from "../../keyboard/index.ts";

type KeyboardOutcome = ReturnType<KeyboardStateStore["lastOutcome"]>;

export interface SendKey {
  readonly nodeId: string;
  readonly sessionId: string;
  readonly occurrenceId?: string;
  readonly agentId?: string;
  /** The occurrence whose pane a session write goes to; two panes can share one session. */
  readonly targetOccurrenceId?: string;
}

/**
 * "user": the operator's own key, committed text, touch insertion or paste, which takes control.
 * "reply": xterm's answer to a query in the pane's output, or anything a pointer produced. A reply
 * goes out only while this tab holds the agent and never takes control.
 */
export type TerminalDataSource = "user" | "reply";

/** The rows remaining after a Clear line, or why it is unclear whether the key worked. */
export type ClearLineReply = InputLineRows | Readonly<{ failed: string }>;

export interface SendTransportContextValue {
  /** Takes waiting messages back at the agent; absent when no connection can. */
  readonly cancelWaiting?: (key: SendKey, epoch: number, sendIds: readonly string[]) => Promise<CancelReply>;
  /** Clears exactly these rows from the agent's input line; absent when no connection can clear it. */
  readonly clearInputLine?: (key: SendKey, epoch: number, rows: readonly string[]) => Promise<ClearLineReply>;
  readonly store: SendStateStore;
  readonly keyboardStore: KeyboardStateStore;
  readonly sendInput: (key: SendKey, epoch: number, text: string) => boolean;
  readonly sendKeys: (key: SendKey, epoch: number, data: string, onHeldDelivery?: KeyboardDeliveryListener, purpose?: "stop") => boolean;
  /** The terminal's answer to a query from the pane, or a mouse report; sent only by the holder. Absent: never sent. */
  readonly sendTerminalReply?: (key: SendKey, epoch: number, data: string) => boolean;
  /** Whether the operator's input takes control in the same request on this connection. Absent means no. */
  readonly takeoverAvailable?: () => boolean;
  readonly effortKeysAvailable?: () => boolean;
  readonly compact?: Readonly<{
    available: () => boolean;
    request: (target: Pick<AgentCompactRequestMessage, "nodeId" | "sessionId">, step: AgentCompactRequestMessage["step"]) =>
      Promise<{ outcome: "accepted" } | { outcome: "refused"; reason: string } | { outcome: "unknown" }>;
  }>;
  readonly sessionCommandsAvailable?: (nodeId: string) => boolean;
  /** One slash command for an idle agent; the answer says only how far it got. */
  readonly sendSessionCommand?: (key: SendKey, epoch: number, text: string) => Promise<
    Readonly<{ outcome: "delivered" }> | Readonly<{ outcome: "menu-open" | "refused" | "unknown"; reason: string }>>;
  readonly sendPrompt: (
    key: SendKey,
    epoch: number,
    text: string,
    attachments?: readonly EncodedPromptAttachment[],
    delivery?: PromptDeliveryWay,
  ) => boolean;
  /** Whether this connection's sidecar offered prompt images in its hello acknowledgement; absent means no. */
  readonly attachmentsNegotiated?: () => boolean;
}

export interface SendProviderProps {
  readonly value: SendTransportContextValue;
  readonly children: ReactNode;
}

const sendTransportContext = createContext<SendTransportContextValue | null>(null);
const emptySendRecords: readonly SendRecord[] = [];

export function SendProvider({ value, children }: SendProviderProps): React.JSX.Element {
  return createElement(sendTransportContext.Provider, { value }, children);
}

/** The send transport, or null on a surface rendered without one. */
export function useOptionalSendTransport(): SendTransportContextValue | null {
  return useContext(sendTransportContext);
}

export function useSendTransport(): SendTransportContextValue {
  const value = useContext(sendTransportContext);
  if (value === null) {
    throw new Error("SendProvider is required before reading send state");
  }
  return value;
}

export function useKeyboardRefusal(key: KeyboardSessionKey | null): string | null {
  const { keyboardStore } = useSendTransport();
  const nodeId = key?.nodeId ?? null;
  const sessionId = key?.sessionId ?? null;
  const subscribe = useCallback((listener: () => void) => keyboardStore.subscribe(listener), [keyboardStore]);
  const getSnapshot = useCallback(
    (): string | null => nodeId === null || sessionId === null
      ? null
      : keyboardStore.get({ nodeId, sessionId }),
    [keyboardStore, nodeId, sessionId],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useKeyboardOutcome(key: KeyboardSessionKey | null): {
  readonly pendingCount: number;
  readonly lastOutcome: KeyboardOutcome | null;
} {
  const { keyboardStore } = useSendTransport();
  const nodeId = key?.nodeId ?? null;
  const sessionId = key?.sessionId ?? null;
  const subscribe = useCallback((listener: () => void) => keyboardStore.subscribe(listener), [keyboardStore]);
  const pendingCount = useSyncExternalStore(
    subscribe,
    () => nodeId === null || sessionId === null ? 0 : keyboardStore.pendingCount({ nodeId, sessionId }),
    () => nodeId === null || sessionId === null ? 0 : keyboardStore.pendingCount({ nodeId, sessionId }),
  );
  const lastOutcome = useSyncExternalStore(
    subscribe,
    () => nodeId === null || sessionId === null ? null : keyboardStore.lastOutcome({ nodeId, sessionId }),
    () => nodeId === null || sessionId === null ? null : keyboardStore.lastOutcome({ nodeId, sessionId }),
  );
  return { pendingCount, lastOutcome };
}

export function useSendRecords(key: SendKey | null): readonly SendRecord[] {
  const { store } = useSendTransport();
  const nodeId = key?.nodeId ?? null;
  const sessionId = key?.sessionId ?? null;
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const getSnapshot = useCallback(
    (): readonly SendRecord[] => nodeId === null || sessionId === null
      ? emptySendRecords
      : store.list(nodeId, sessionId),
    [nodeId, sessionId, store],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
