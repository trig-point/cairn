import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import {
  AnswerStateStore,
  type AnswerRecord,
} from "../state.ts";

interface AnswerSessionKey {
  readonly nodeId: string;
  readonly sessionId: string;
}

export interface AnswerRecordKey extends AnswerSessionKey {
  readonly agentId: string;
  readonly questionId: string;
}

export interface AnswerTransportContextValue {
  readonly store: AnswerStateStore;
  readonly sendAnswer: (
    key: AnswerSessionKey,
    agentId: string,
    questionId: string,
    epoch: number,
    answer: string,
    freeText?: boolean,
    open?: boolean,
  ) => string | null;
}

interface AnswerProviderProps {
  readonly value: AnswerTransportContextValue;
  readonly children: ReactNode;
}

const answerTransportContext = createContext<AnswerTransportContextValue | null>(null);

export function AnswerProvider({ value, children }: AnswerProviderProps): React.JSX.Element {
  return createElement(answerTransportContext.Provider, { value }, children);
}

export function useAnswerTransport(): AnswerTransportContextValue {
  const value = useContext(answerTransportContext);
  if (value === null) {
    throw new Error("AnswerProvider is required before reading answer state");
  }
  return value;
}

export function useAnswerRecord(key: AnswerRecordKey | null): AnswerRecord | undefined {
  const { store } = useAnswerTransport();
  const getSnapshot = useCallback(
    (): AnswerRecord | undefined => key === null
      ? undefined
      : store.latestForQuestion(key.nodeId, key.sessionId, key.agentId, key.questionId),
    [key, store],
  );
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
