import type { ClientMessage, ErrorMessage, ServerMessage } from "@cairn/contract";

import { createClientRequestId } from "../transport/index.ts";

/** How a pane that is not an agent's is named on the socket. */
export interface PaneWire {
  outgoing(message: ClientMessage): ClientMessage;
  incoming(message: ServerMessage): ServerMessage;
  /** True when the pane takes nothing from the error: the stream stopped, or a size was not taken. */
  failed(requestId: string | undefined, code: ErrorMessage["code"], message: string): boolean;
  /** Whether this re-attach's first frame has another size than the last one drawn; true only once. */
  resized(message: ServerMessage): boolean;
  /** Sends typed or pasted text once. Nothing is kept, so nothing can be sent a second time. */
  type(data: string, post: (message: ClientMessage) => boolean): void;
  /** Whether the last frame drawn has another size than this one. */
  differs(fit: Size): boolean;
}

type Size = Readonly<{ width: number; height: number }>;

/** What a terminal's replies are given in place of an agent's machine and session. */
export const TERMINAL_PANE = { nodeId: "terminal", sessionId: "terminal" } as const;

const INPUT_REQUEST = "terminal-keys";

export function createTerminalWire(
  id: string,
  onStop: (code: ErrorMessage["code"], message: string) => void,
  /** The words to show about typed text, or undefined once more is typed. */
  onInput: (problem: string | undefined) => void,
): PaneWire {
  let attach: string | undefined;
  let size: Size | undefined;
  let moved = false;
  const differs = (other: Size): boolean =>
    size !== undefined && (size.width !== other.width || size.height !== other.height);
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
        moved = differs(message.geometry);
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
      if (requestId?.includes(INPUT_REQUEST) === true) {
        onInput(message);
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
    type(data, post) {
      onInput(undefined);
      if (!post({ type: "terminal.keys", requestId: createClientRequestId(INPUT_REQUEST), id, data })) onInput("Not sent");
    },
    differs,
  };
}
