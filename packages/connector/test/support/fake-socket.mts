import type { UplinkSocket, UplinkSocketFactory } from "../../src/index.ts";
import type { UplinkClose, UplinkRefusal } from "../../src/uplink/socket.ts";

/** ws refuses a close reason over this, so a fake that accepts one proves nothing about the real seam. */
const WS_CLOSE_REASON_LIMIT_BYTES = 123;
const CLOSE_NORMAL = 1000;

/** What a socket does when its owner asks it to go. Each one is a real ws or network behaviour. */
export type SocketHazard =
  /** Answers the close on the next turn, as a healthy peer does. */
  | "none"
  /** Throws out of close, as ws does for a reason it refuses, and stays CLOSING afterwards. */
  | "close-throws"
  /** Accepts the close and never answers it, as a peer whose process is gone does. */
  | "ignores-close";

export type FakeSocket = UplinkSocket & {
  readonly sent: string[];
  readonly closeReasons: string[];
  closedWith: string | undefined;
  terminated: boolean;
  hazard: SocketHazard;
  /** ws throws from terminate on a socket already torn down, which leaves no way out at all. */
  refusesTerminate: boolean;
  open(): void;
  receive(text: string): void;
  /** The peer's own close, which is what the connector hears rather than its own request. */
  remoteClose(reason: string, code?: number): void;
  /** A dial the sidecar refused before the upgrade, which never opens and never closes. */
  refuse(refusal: UplinkRefusal): void;
  fail(error: Error): void;
};

export function fakeSocket(hazard: SocketHazard = "none"): FakeSocket {
  const sent: string[] = [];
  const closeReasons: string[] = [];
  let openListener: (() => void) | undefined;
  let messageListener: ((text: string) => void) | undefined;
  let closeListener: ((close: UplinkClose) => void) | undefined;
  let refusalListener: ((refusal: UplinkRefusal) => void) | undefined;
  let errorListener: ((error: Error) => void) | undefined;
  let answered = false;
  const socket: FakeSocket = {
    sent,
    closeReasons,
    closedWith: undefined,
    terminated: false,
    hazard,
    refusesTerminate: false,
    isOpen: () => socket.closedWith === undefined && !socket.terminated,
    send: (text) => {
      sent.push(text);
    },
    close: (_code, reason) => {
      closeReasons.push(reason);
      if (Buffer.byteLength(reason, "utf8") > WS_CLOSE_REASON_LIMIT_BYTES) {
        throw new RangeError("The message must not be greater than 123 bytes");
      }
      if (socket.hazard === "close-throws") {
        throw new Error("this socket refuses to close");
      }
      socket.closedWith = reason;
      if (socket.hazard === "ignores-close") {
        return;
      }
      queueMicrotask(() => {
        socket.remoteClose(reason);
      });
    },
    terminate: () => {
      if (socket.refusesTerminate) {
        throw new Error("this socket refuses to be aborted");
      }
      socket.terminated = true;
      socket.remoteClose("terminated");
    },
    bufferedBytes: () => 0,
    onOpen: (listener) => {
      openListener = listener;
    },
    onMessage: (listener) => {
      messageListener = listener;
    },
    onClose: (listener) => {
      closeListener = listener;
    },
    onUnexpectedResponse: (listener) => {
      refusalListener = listener;
    },
    onError: (listener) => {
      errorListener = listener;
    },
    open: () => openListener?.(),
    receive: (text) => messageListener?.(text),
    remoteClose: (reason, code = CLOSE_NORMAL) => {
      if (answered) {
        return;
      }
      answered = true;
      closeListener?.({ code, reason });
    },
    refuse: (refusal) => refusalListener?.(refusal),
    fail: (error) => errorListener?.(error),
  };
  return socket;
}

export type FakeSocketWorld = Readonly<{
  factory: UplinkSocketFactory;
  sockets: FakeSocket[];
  /** Applied to the next socket the factory hands out, so one leg can be made to misbehave. */
  setNextHazard(hazard: SocketHazard): void;
  control(): FakeSocket;
  latest(): FakeSocket;
}>;

export function fakeSockets(): FakeSocketWorld {
  const sockets: FakeSocket[] = [];
  let nextHazard: SocketHazard = "none";
  return {
    factory: () => {
      const socket = fakeSocket(nextHazard);
      nextHazard = "none";
      sockets.push(socket);
      return socket;
    },
    sockets,
    setNextHazard: (hazard) => {
      nextHazard = hazard;
    },
    control: () => {
      const socket = sockets[0];
      if (socket === undefined) {
        throw new Error("the connector has not dialled its control connection");
      }
      return socket;
    },
    latest: () => {
      const socket = sockets.at(-1);
      if (socket === undefined) {
        throw new Error("the connector has dialled nothing");
      }
      return socket;
    },
  };
}
