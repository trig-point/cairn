import type { AskOperation, AskResult, DirectorSnapshot, OperatorAskRequestMessage, ServerMessage } from "@cairn/contract";
import { createClientRequestId } from "./hello.ts";

type Pending = { settle: (result: AskResult | Error) => void };
let nextConnection = 0;
const answerActions: ReadonlySet<AskOperation["action"]> = new Set(["post-answer", "get-answer", "open-answer", "list-answers"]);

export function createOperatorAskTransport(send: (text: string) => boolean) {
  const pending = new Map<string, Pending>();
  const listeners = new Set<() => void>();
  const directorListeners = new Set<(snapshot: DirectorSnapshot) => void>();
  let connection = 0;
  let answersSupported = false;
  let directorSupported = false;
  function publish(next: number): void {
    connection = next;
    for (const listener of listeners) listener();
  }
  return {
    client: {
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      connection: () => connection,
      directorSupported: () => directorSupported,
      subscribeDirector: (listener: (snapshot: DirectorSnapshot) => void) => {
        directorListeners.add(listener);
        return () => { directorListeners.delete(listener); };
      },
      async request(operation: AskOperation): Promise<AskResult> {
        if (!connection) throw new Error("Operator asks unavailable");
        if (!answersSupported && answerActions.has(operation.action)) throw new Error("Operator answers unavailable");
        if (!directorSupported && (operation.action === "get-director" || operation.action === "set-director")) {
          throw new Error("Director designation unavailable");
        }
        const requestId = createClientRequestId("operator-ask");
        const request: OperatorAskRequestMessage = { type: "operator.ask.request", requestId, operation };
        return new Promise((resolve, reject) => {
          const settle = (result: AskResult | Error) => {
            clearTimeout(timer);
            pending.delete(requestId);
            if (result instanceof Error) reject(result);
            else resolve(result);
          };
          const timer = setTimeout(() => settle(new Error("Ask request timed out")), 10_000);
          pending.set(requestId, { settle });
          try {
            if (send(JSON.stringify(request))) return;
          } catch {
            settle(new Error("Ask request could not be sent"));
            return;
          }
          settle(new Error("Ask request could not be sent"));
        });
      },
    },
    receive(message: ServerMessage): boolean {
      if (message.type !== "operator.ask.result" && message.type !== "error") return false;
      const request = message.requestId === undefined ? undefined : pending.get(message.requestId);
      if (request === undefined) {
        if (message.type === "operator.ask.result" && message.requestId === undefined && message.result.kind === "director") {
          for (const listener of directorListeners) listener(message.result);
        }
        return message.type === "operator.ask.result";
      }
      request.settle(message.type === "error" ? new Error(message.message) : message.result);
      return true;
    },
    connect(answers: boolean, director = false) {
      answersSupported = answers;
      directorSupported = director;
      publish(++nextConnection);
    },
    disconnect() {
      for (const request of pending.values()) request.settle(new Error("Disconnected from operator asks"));
      if (connection) publish(0);
    },
  };
}

export type OperatorAskClient = ReturnType<typeof createOperatorAskTransport>["client"];
