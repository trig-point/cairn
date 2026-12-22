import type { ClientMessage, ErrorMessage, ServerMessage } from "@cairn/contract";

/** How a pane that is not an agent's is named on the socket. */
export interface PaneWire {
  outgoing(message: ClientMessage): ClientMessage;
  incoming(message: ServerMessage): ServerMessage;
  /** True when the pane takes nothing from the error: the stream stopped, or a size was not taken. */
  failed(requestId: string | undefined, code: ErrorMessage["code"], message: string): boolean;
  /** Whether this re-attach's first frame has another size than the last one drawn; true only once. */
  resized(message: ServerMessage): boolean;
}

/** What a terminal's replies are given in place of an agent's machine and session. */
export const TERMINAL_PANE = { nodeId: "terminal", sessionId: "terminal" } as const;

export function createTerminalWire(id: string, onStop: (code: ErrorMessage["code"], message: string) => void): PaneWire {
  let attach: string | undefined;
  let size: Readonly<{ width: number; height: number }> | undefined;
  let moved = false;
  return {
    outgoing(message) {
      if (message.type === "pane.attach") {
        attach = message.requestId;
        return { type: message.type, requestId: message.requestId, operatorTerminalId: id };
      }
      if (message.type === "pane.resize") {
        return { type: message.type, requestId: message.requestId, operatorTerminalId: id, geometry: message.geometry };
      }
      return message.type === "pane.detach"
        ? { type: message.type, requestId: message.requestId, operatorTerminalId: id }
        : message;
    },
    incoming(message) {
      if (!("operatorTerminalId" in message) || message.operatorTerminalId !== id) return message;
      if (message.type === "pane.snapshot") {
        moved = size !== undefined && (size.width !== message.geometry.width || size.height !== message.geometry.height);
      }
      if (message.type === "pane.snapshot" || message.type === "pane.output") size = message.geometry;
      const { operatorTerminalId, ...reply } = message;
      return { ...reply, ...TERMINAL_PANE, paneId: operatorTerminalId } as ServerMessage;
    },
    failed(requestId, code, message) {
      // A stream stops with an error on its attach, long after that attach succeeded.
      if (requestId !== undefined && requestId === attach && code !== "resync-required") {
        onStop(code, message);
        return true;
      }
      // Nothing follows a size that was not taken: the next focus or change of the page sends again.
      return requestId?.includes("-resize-") === true;
    },
    resized(message) {
      if (message.type !== "pane.snapshot" || !moved) return false;
      moved = false;
      return true;
    },
  };
}
