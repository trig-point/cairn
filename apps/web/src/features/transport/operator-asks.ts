import type { AskOperation, AskResult, ClientMessage, DirectorSnapshot, ErrorMessage, ServerMessage } from "@cairn/contract";
import { DisplayHold } from "../../shared/fleet/displayHold.ts";
import { createClientRequestId } from "./hello.ts";

type Pending = { settle: (result: AskResult | Error) => void };
const IMAGE_ANSWER_DEADLINE_MS = 120_000;

/** The host's refusal, with the code that tells an ended sign-in from any other. */
export class AskRefusal extends Error {
  readonly code: ErrorMessage["code"];
  constructor(message: string, code: ErrorMessage["code"]) {
    super(message);
    this.code = code;
  }
}
let nextConnection = 0;

export function createOperatorAskTransport(send: (text: string) => boolean) {
  const pending = new Map<string, Pending>();
  const display = new DisplayHold<Readonly<{ openAsks: number; unreadAnswers: number }>>();
  const listeners = new Set<() => void>();
  const directorListeners = new Set<(snapshot: DirectorSnapshot) => void>();
  let connection = 0;
  function publish(next: number): void {
    connection = next;
    for (const listener of listeners) listener();
  }
  async function exchange(message: ClientMessage & Readonly<{ requestId: string }>): Promise<AskResult> {
    if (!connection) throw new Error("Operator asks unavailable");
    const { requestId } = message;
    return new Promise((resolve, reject) => {
      const settle = (result: AskResult | Error) => {
        clearTimeout(timer);
        pending.delete(requestId);
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      const withImages = message.type === "operator.ask.request" && message.operation.action === "answer"
        && message.operation.attachments !== undefined;
      const timer = setTimeout(() => settle(new Error("Ask request timed out")), withImages ? IMAGE_ANSWER_DEADLINE_MS : 10_000);
      pending.set(requestId, { settle });
      try {
        if (send(JSON.stringify(message))) return;
      } catch {
        settle(new Error("Ask request could not be sent"));
        return;
      }
      settle(new Error("Ask request could not be sent"));
    });
  }
  return {
    client: {
      display,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      connection: () => connection,
      subscribeDirector: (listener: (snapshot: DirectorSnapshot) => void) => {
        directorListeners.add(listener);
        return () => { directorListeners.delete(listener); };
      },
      request: (operation: AskOperation): Promise<AskResult> =>
        exchange({ type: "operator.ask.request", requestId: createClientRequestId("operator-ask"), operation }),
      run: (askId: string, updatedAt: string, endedRunId?: string): Promise<AskResult> => exchange({
        type: "operator.ask.run", requestId: createClientRequestId("operator-ask-run"), askId, runId: crypto.randomUUID(), updatedAt,
        ...(endedRunId === undefined ? {} : { endedRunId }),
      }),
      output: (askId: string): Promise<AskResult> =>
        exchange({ type: "operator.ask.output", requestId: createClientRequestId("operator-ask-output"), askId }),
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
      request.settle(message.type === "error" ? new AskRefusal(message.message, message.code) : message.result);
      return true;
    },
    connect() {
      publish(++nextConnection);
    },
    disconnect() {
      for (const request of pending.values()) request.settle(new Error("Disconnected from operator asks"));
      if (connection) publish(0);
    },
  };
}

export type OperatorAskClient = ReturnType<typeof createOperatorAskTransport>["client"];
