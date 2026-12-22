import type { ClientMessage, ErrorMessage, ServerMessage } from "@cairn/contract";

/** How a pane that is not an agent's is named on the socket, and when its size goes out. */
export interface PaneWire {
  /** Undefined holds the message back until the first frame says whether it is needed. */
  outgoing(message: ClientMessage): ClientMessage | undefined;
  incoming(message: ServerMessage): ServerMessage;
  /** True when the error stopped the stream, so the pane takes nothing from it. */
  failed(requestId: string | undefined, code: ErrorMessage["code"], message: string): boolean;
  /** Asked once the pane has taken an attach's first frame. */
  attached(reverted: boolean): AttachFollowUp;
}

type AttachFollowUp =
  /** The held size is needed after all. */
  | Readonly<{ send: ClientMessage }>
  /** The held size is not needed, and this tells the pane it was answered. */
  | Readonly<{ answer: ServerMessage }>
  /** The pane sent nothing and must send its size. */
  | "resize"
  | undefined;

/** What a terminal's replies are given in place of an agent's machine and session. */
export const TERMINAL_PANE = { nodeId: "terminal", sessionId: "terminal" } as const;

type Size = Readonly<{ width: number; height: number }>;
type Resize = Extract<ClientMessage, { type: "pane.resize" }>;

const sameSize = (left: Size | undefined, right: Size): boolean =>
  left?.width === right.width && left.height === right.height;

export function createTerminalWire(id: string, onStop: (code: ErrorMessage["code"], message: string) => void): PaneWire {
  const attaches = new Set<string>();
  const resizes = new Map<string, Size>();
  let unconfirmed = 0;
  let owed = false;
  // A refused size goes again at the attach after the one the refusal causes, so it cannot loop.
  let refused: "recovering" | "due" | undefined;
  // The size of the last frame drawn, and the last size the shell answered for.
  let seen: Size | undefined;
  let confirmed: Size | undefined;
  let attaching = false;
  let sentWithAttach = false;
  let moved = false;
  let held: Resize | undefined;
  const named = ({ requestId, geometry }: Resize): ClientMessage => {
    resizes.set(requestId, geometry);
    refused = undefined;
    return { type: "pane.resize", requestId, operatorTerminalId: id, geometry };
  };
  return {
    outgoing(message) {
      if (message.type === "pane.attach") {
        attaches.add(message.requestId);
        attaching = true;
        sentWithAttach = false;
        held = undefined;
        return { type: message.type, requestId: message.requestId, operatorTerminalId: id };
      }
      if (message.type === "pane.resize") {
        // An unchanged size sent with a re-attach waits: the shell usually still has it.
        if (attaching && seen !== undefined && sameSize(confirmed, message.geometry)) {
          held = message;
          return undefined;
        }
        sentWithAttach ||= attaching;
        return named(message);
      }
      return message.type === "pane.detach"
        ? { type: message.type, requestId: message.requestId, operatorTerminalId: id }
        : message;
    },
    incoming(message) {
      if (!("operatorTerminalId" in message) || message.operatorTerminalId !== id) return message;
      if (message.type === "pane.resized") {
        unconfirmed = 0;
        confirmed = resizes.get(message.requestId) ?? confirmed;
      }
      if (message.type === "pane.snapshot") moved = seen !== undefined && !sameSize(seen, message.geometry);
      if (message.type === "pane.snapshot" || message.type === "pane.output") seen = message.geometry ?? seen;
      const { operatorTerminalId, ...reply } = message;
      return { ...reply, ...TERMINAL_PANE, paneId: operatorTerminalId } as ServerMessage;
    },
    failed(requestId, code, message) {
      if (requestId === undefined) return false;
      // A stream stops with an error on its attach, long after that attach succeeded.
      if (attaches.has(requestId) && code !== "resync-required") {
        onStop(code, message);
        return true;
      }
      if (!resizes.has(requestId)) return false;
      // A resize can be repeated, but a machine that never confirms one is asked only once more.
      if (code === "delivery-unconfirmed") owed = ++unconfirmed === 1;
      else refused = "recovering";
      return false;
    },
    attached(reverted) {
      const needed = owed || refused === "due" || (moved && !reverted && !sentWithAttach);
      if (refused === "recovering") refused = "due";
      const waiting = held;
      attaching = false;
      owed = false;
      moved = false;
      held = undefined;
      if (waiting === undefined) return needed ? "resize" : undefined;
      if (needed) return { send: named(waiting) };
      return { answer: { type: "pane.resized", requestId: waiting.requestId, ...TERMINAL_PANE, paneId: id,
        geometry: waiting.geometry, outcome: "applied" } };
    },
  };
}
