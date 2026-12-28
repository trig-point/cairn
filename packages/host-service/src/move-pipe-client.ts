import { MOVE_PIPE_MESSAGE_BYTES, movePipeTarget } from "@cairn/contract/host-move";
import WebSocket, { createWebSocketStream } from "ws";
import { loadLanePlaneEndpoint, type PlaneEndpoint } from "./plane-client.ts";

/** One machine's end of the pipe through the host. The bytes arrive in order, but in pieces of any size. */
export type MovePipeEnd = Readonly<{
  /** Resolves once the bytes have left this program, so a slow receiver slows the caller. */
  send(bytes: Buffer): Promise<void>;
  /** Always ends with an error: the host can't tell an end from a cut, so the content itself must say that it is complete. */
  received: AsyncIterable<Buffer>;
  /** Ends the pipe for both machines. What the other one hasn't received yet is lost, so wait for its answer first. */
  close(): void;
}>;

/** The host refused the machine or the key, or the move isn't open. Its log says which. */
export class MovePipeRefused extends Error {}

/** The address and credential of this machine's own connector. On the host that is its own uplink, without the tunnel. */
export const loadMovePipeEndpoint = (environment: NodeJS.ProcessEnv, receiverKey: string, signal: AbortSignal): Promise<PlaneEndpoint> =>
  loadLanePlaneEndpoint(environment, signal, MOVE_PIPE_MESSAGE_BYTES, movePipeTarget(receiverKey));

/** Dials once; whoever calls decides whether to dial again. */
export async function openMovePipe({ url, protocols, headers, maxPayload }: PlaneEndpoint, signal: AbortSignal): Promise<MovePipeEnd> {
  signal.throwIfAborted();
  const socket = new WebSocket(url, [...protocols], { headers: { ...headers }, followRedirects: false, perMessageDeflate: false, ...maxPayload !== undefined && { maxPayload } });
  const stop = () => { socket.terminate(); };
  signal.addEventListener("abort", stop, { once: true });
  socket.once("close", () => { signal.removeEventListener("abort", stop); });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    // The library's own message can quote the request, and with it the credential.
    socket.on("error", () => { reject(signal.aborted ? signal.reason as Error : new Error("The host can't be reached.")); });
    socket.once("unexpected-response", (_request, { statusCode }) => {
      socket.terminate();
      reject(statusCode === 403 ? new MovePipeRefused("The host refused the pipe. Its log says why.") : new Error(`The host answered with HTTP ${String(statusCode)}.`));
    });
  });
  const stream = createWebSocketStream(socket, { readableHighWaterMark: 4 * MOVE_PIPE_MESSAGE_BYTES });
  stream.on("error", () => undefined);
  const cut = () => new Error("The pipe was cut.");
  return {
    async send(bytes) {
      for (let at = 0; at < bytes.length; at += MOVE_PIPE_MESSAGE_BYTES) {
        await new Promise<void>((resolve, reject) => {
          socket.send(bytes.subarray(at, at + MOVE_PIPE_MESSAGE_BYTES), (error) => { if (error) reject(cut()); else resolve(); });
        });
      }
    },
    received: (async function* () {
      try { for await (const bytes of stream) yield bytes as Buffer; } catch (error) { throw new Error("The pipe was cut.", { cause: error }); }
      throw cut();
    })(),
    close: stop,
  };
}
