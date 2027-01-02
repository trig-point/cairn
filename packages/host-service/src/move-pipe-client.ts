import { constants as osConstants } from "node:os";
import { connectCauseRetryable, describeConnectCause } from "@cairn/contract/connect-retry";
import { GATEWAY_TRANSFER_FAILED, gatewayTransferErrorClassSchema, MOVE_PIPE_KEY_HEADER, MOVE_PIPE_MESSAGE_BYTES, MOVE_PIPE_PATH } from "@cairn/contract/host-move";
import WebSocket, { createWebSocketStream } from "ws";
import { loadLanePlaneEndpoint, type PlaneEndpoint } from "./plane-client.ts";
import { transportDebugEnabled } from "./transport-debug.ts";

/** One machine's end of the pipe through the host. The bytes arrive in order, but in pieces of any size. */
export type MovePipeEnd = Readonly<{
  /** Resolves once the bytes have left this program, so a slow receiver slows the caller. */
  send(bytes: Buffer): Promise<void>;
  /** Always ends with an error: the host can't tell an end from a cut, so the content itself must say that it is complete. Leaving the loop keeps the pipe open for the answer. */
  received: AsyncIterable<Buffer>;
  /** Ends the pipe for both machines. What the other one hasn't received yet is lost, so wait for its answer first. */
  close(): void;
}>;

/** The host refused the machine's credential, the machine or the key, or the move isn't open. */
export class MovePipeRefused extends Error {}
export class MovePipeCut extends Error {
  constructor(message = "The pipe was cut.", options?: ErrorOptions) { super(message, options); }
}

export function gatewayTransferRefusal(error: unknown): { refused: string; errorClass?: string } {
  if (error instanceof MovePipeCut) return { refused: "The move connection was cut. Reconnect both machines before starting a new move." };
  if (error instanceof MovePipeRefused) return { refused: "The host refused the move connection. Check that the move is still open." };
  const cause = error instanceof Error ? error.cause : undefined;
  const code = (value: unknown) => value instanceof Error && "code" in value ? value.code : undefined;
  switch (code(error) ?? code(cause)) {
    case "GATEWAY_BUSY": return { refused: "Another command holds the gateway install lock. Wait for it to finish." };
    case "GATEWAY_DOCKER": return { refused: "Docker does not answer on this machine." };
    case "ENOSPC": return { refused: "There is not enough space for the gateway transfer. Free space before starting a new move." };
    case "GATEWAY_IMAGE_INSPECT": return { refused: "Docker could not inspect codex-lb's image." };
    case "GATEWAY_TRIED_IMAGE": return { refused: "codex-lb does not run a tried and approved image." };
    case "GATEWAY_HOLD": return { refused: "The saved source stop is missing or a gateway has run again. Check the source before starting a new move." };
    case "GATEWAY_TRIAL_MISMATCH": return { refused: "A different gateway check is saved. Run cairn role-move end to clean up." };
    case "GATEWAY_LEFTOVER": return { refused: "A gateway helper may remain. Go back to clean up, then start a new move." };
    case "MOVE_RECEIVER": return { refused: "The current move receiver is unavailable. Start a new move after going back." };
    case "MOVE_DAMAGED": return { refused: "The gateway transfer data is damaged or incomplete. Start a new move after going back." };
    default: return { refused: GATEWAY_TRANSFER_FAILED,
      errorClass: gatewayTransferErrorClassSchema.safeParse(error instanceof Error ? error.constructor.name : undefined).data ?? "UnknownError" };
  }
}

/** The address and credential of this machine's own connector. On the host that is its own uplink, without the tunnel. */
export const loadMovePipeEndpoint = async (environment: NodeJS.ProcessEnv, receiverKey: string, signal: AbortSignal): Promise<PlaneEndpoint> =>
  ({ ...await loadLanePlaneEndpoint(environment, signal, MOVE_PIPE_MESSAGE_BYTES, MOVE_PIPE_PATH), headers: { [MOVE_PIPE_KEY_HEADER]: receiverKey } });

export type DialMovePipe = (receiverKey: string, signal: AbortSignal) => Promise<MovePipeEnd>;
export const dialMovePipe = (environment: NodeJS.ProcessEnv): DialMovePipe => async (receiverKey, signal) => {
  const endpoint = await loadMovePipeEndpoint(environment, receiverKey, signal).catch((error: unknown) => {
    throw new Error("Could not read the move pipe connection settings.", { cause: error instanceof Error ? error.name : undefined });
  });
  return openMovePipe(endpoint, signal);
};

/** Dials once; whoever calls decides whether to dial again. */
export async function openMovePipe({ url, protocols, headers, maxPayload }: PlaneEndpoint, signal: AbortSignal): Promise<MovePipeEnd> {
  signal.throwIfAborted();
  if (transportDebugEnabled()) throw new Error("Disable NODE_DEBUG for the pipe.");
  const socket = new WebSocket(url, [...protocols], { headers: { ...headers }, followRedirects: false, perMessageDeflate: false, ...maxPayload !== undefined && { maxPayload } });
  // The relay can forward a waiting peer's first frame in the same read as the upgrade.
  const stream = createWebSocketStream(socket, { readableHighWaterMark: 4 * MOVE_PIPE_MESSAGE_BYTES });
  stream.on("error", () => undefined);
  const stop = () => { socket.terminate(); };
  signal.addEventListener("abort", stop, { once: true });
  socket.once("close", () => { signal.removeEventListener("abort", stop); });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    // The library's own message can quote the request, and with it the credential.
    socket.on("error", error => {
      const code = "code" in error ? error.code : undefined;
      const errno = typeof code === "string" && (Object.hasOwn(osConstants.errno, code) || code === "ENOTFOUND") ? code : undefined;
      const cause = errno === undefined ? undefined : { errno };
      const message = cause === undefined ? "Could not connect to the move pipe." : `Could not connect to the move pipe (${describeConnectCause(cause)}).`;
      if (signal.aborted) reject(new Error("The move stopped."));
      else if (cause !== undefined && connectCauseRetryable(cause)) reject(new MovePipeCut(message));
      else reject(new Error(message));
    });
    socket.once("unexpected-response", (_request, { statusCode }) => {
      socket.terminate();
      if (statusCode === undefined) { reject(new Error("The host did not return an HTTP status.")); return; }
      const cause = { status: statusCode };
      const message = `The host answered with ${describeConnectCause(cause)}.`;
      if (statusCode === 403) reject(new MovePipeRefused("The host refused the pipe. Its log says why."));
      else if (connectCauseRetryable(cause)) reject(new MovePipeCut(message));
      else reject(new Error(message));
    });
  });
  return {
    async send(bytes) {
      for (let at = 0; at < bytes.length; at += MOVE_PIPE_MESSAGE_BYTES) {
        await new Promise<void>((resolve, reject) => {
          socket.send(bytes.subarray(at, at + MOVE_PIPE_MESSAGE_BYTES), (error) => {
            if (error) reject(new MovePipeCut(undefined, { cause: error })); else resolve();
          });
        });
      }
    },
    received: (async function* () {
      // Read errors can include peer data. Write errors come from the local send callback.
      try { for await (const bytes of stream.iterator({ destroyOnReturn: false })) yield bytes as Buffer; }
      catch (error) { throw new MovePipeCut(undefined, { cause: error instanceof Error ? error.name : undefined }); }
      throw new MovePipeCut();
    })(),
    close: stop,
  };
}
