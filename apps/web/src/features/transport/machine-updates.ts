import type { ClientMessage, MachineUpdateRun, ServerMessage } from "@cairn/contract";
import type { MachineUpdateClient, MachineUpdateView } from "../../shared/fleet/machine-updates.ts";
import { createClientRequestId } from "./hello.ts";
import { REPLY_WAIT_MS } from "./terminals.ts";

const SIGN_IN_AGAIN = "Sign in again";
const NOT_SENT = "Not sent";

export function createMachineUpdateTransport(send: (text: string) => boolean) {
  const listeners = new Set<() => void>();
  const pending = new Map<string, (reply: ServerMessage | string) => void>();
  let view: MachineUpdateView;
  let connected = false;
  let listRequestId: string | undefined;

  const publish = (next: MachineUpdateView): void => {
    view = next;
    for (const listener of listeners) listener();
  };

  /** Settles with the host's reply, or with the words for a request that got none. */
  const ask = (message: ClientMessage & Readonly<{ requestId: string }>, unconfirmed: string): Promise<ServerMessage | string> =>
    new Promise((resolve) => {
      const settle = (reply: ServerMessage | string): void => {
        clearTimeout(timer);
        pending.delete(message.requestId);
        resolve(reply);
      };
      const timer = setTimeout(() => settle(unconfirmed), REPLY_WAIT_MS);
      pending.set(message.requestId, settle);
      try {
        if (!connected || !send(JSON.stringify(message))) settle(NOT_SENT);
      } catch (error: unknown) {
        console.error("Machine update request could not be sent", error);
        settle(NOT_SENT);
      }
    });

  const askForList = (): Promise<ServerMessage | string> => {
    listRequestId = createClientRequestId("machine-update-list");
    return ask({ type: "machine.update.subscribe", requestId: listRequestId }, "Not confirmed");
  };

  /** A click handed to a dead connection is delivered later. This read fails first, so none is left to arrive. */
  const clicked = async (message: ClientMessage & Readonly<{ requestId: string }>): Promise<MachineUpdateRun | string> => {
    const list = await askForList();
    if (typeof list === "string") return list;
    const reply = await ask(message, "Not confirmed");
    if (typeof reply === "string") return reply;
    return reply.type === "machine.update.result" && reply.result.kind === "run" ? reply.result.run : "Not confirmed";
  };

  const client: MachineUpdateClient = {
    subscribe(listener) {
      listeners.add(listener);
      // Asked only once a page shows updates, so a connection sends nothing for the others.
      if (connected && listRequestId === undefined) void askForList();
      return () => { listeners.delete(listener); };
    },
    view: () => view,
    run: (nodeId, build, endedRunId) => clicked({ type: "machine.update.run", requestId: createClientRequestId("machine-update-run"), nodeId, build,
      runId: crypto.randomUUID(), ...(endedRunId === undefined ? {} : { endedRunId }) }),
    check: (nodeId, runId) => clicked({ type: "machine.update.check", requestId: createClientRequestId("machine-update-check"), nodeId, runId }),
    async output(nodeId) {
      const reply = await ask({ type: "machine.update.output", requestId: createClientRequestId("machine-update-output"), nodeId }, "Output not read");
      if (typeof reply === "string") return reply;
      return reply.type === "machine.update.result" && reply.result.kind === "output" ? reply.result : "Output not read";
    },
  };

  /** The reply to a click can come before the list that holds its run, but never replaces a later reading of it. */
  const keepStarted = (run: MachineUpdateRun): void => {
    const runs = view?.runs ?? [];
    // Except a check that the click has just started again, which no list of this connection may hold yet.
    if (runs.some(({ id, check }) => id === run.id && !(run.check?.state === "checking" && check?.state === "failed"))) return;
    publish({ ...view, connected, runs: [...runs.filter(({ nodeId }) => nodeId !== run.nodeId), run] });
  };

  return {
    client,
    connect(): void {
      connected = true;
      if (listeners.size > 0) void askForList();
    },
    disconnect(): void {
      connected = false;
      listRequestId = undefined;
      for (const settle of [...pending.values()]) settle("Not confirmed");
      if (view !== undefined) publish({ ...view, connected: false });
    },
    receive(message: ServerMessage): boolean {
      if (message.type !== "machine.update.list" && message.type !== "machine.update.result" && message.type !== "error") return false;
      const settle = message.requestId === undefined ? undefined : pending.get(message.requestId);
      if (message.type === "error") {
        const isList = message.requestId !== undefined && message.requestId === listRequestId;
        if (settle === undefined && !isList) return false;
        const problem = message.code === "unauthorized" ? SIGN_IN_AGAIN : message.message;
        if (isList) publish({ connected, runs: view?.runs ?? [], problem });
        settle?.(problem);
        return true;
      }
      if (message.type === "machine.update.list") {
        if (message.requestId === listRequestId) publish({ connected, runs: message.runs });
      } else if (message.result.kind === "run") keepStarted(message.result.run);
      settle?.(message);
      return true;
    },
  };
}
