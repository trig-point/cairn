import type { Socket } from "node:net";
import { keylessBalancerHead } from "../../src/model-gateway/acceptance.ts";

const PROBE_HEADS = [keylessBalancerHead("claude"), keylessBalancerHead("codex")];

/**
 * Answers the gateway's keyless admission request the way a real balancer's auth gate does (407),
 * and hands every other connection to `handler` with its first bytes put back.
 */
export function answering(handler: (socket: Socket) => void): (socket: Socket) => void {
  return (socket) => {
    socket.once("readable", () => {
      const first = socket.read() as Buffer | null;
      if (first !== null && PROBE_HEADS.includes(first.toString("latin1"))) {
        socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      if (first !== null) socket.unshift(first);
      // Dropping the readable listener queues a tick that resumes the socket once it has a data
      // listener, which would undo a handler's own pause(); the handler runs after that tick.
      process.nextTick(() => handler(socket));
    });
  };
}
