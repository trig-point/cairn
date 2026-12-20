import { randomUUID } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS } from "@cairn/contract/config";
import { MAX_REVIEW_SEAT_REPLY_BYTES, MAX_REVIEW_SEAT_REQUEST_BYTES, REVIEW_SEAT_BUDGET_MS, REVIEW_SEAT_REQUEST,
  REVIEW_SEAT_SETTLE_MS, parseConnectorFrame, parseSidecarFrame, REVIEW_SEAT_REPLY, ReviewSeatRequestError, reviewSeatClock, UplinkWireError,
  reviewSeatRefusal, reviewSeatReply, serializeFrame, type ReviewSeatClock, type ReviewSeatResult,
  type ReviewSeatStart } from "@cairn/contract/fleet";
import { authenticateLocalClient, closeServer, listenOwnerOnly, prepareOwnerOnlySocket, readLocalLine } from "./local-socket.ts";
import { withSpawnRelayConnection } from "./spawn-relay-client.ts";

export const localReviewSeatPath = (stateRoot: string): string => join(stateRoot, "review-seat.sock");
export type LocalReviewSeatRequest = Omit<ReviewSeatStart, "type" | "kind" | "attempt">;
export type LocalReviewSeatResult = ReviewSeatResult & { message?: string };
type CallSeat = (frame: ReviewSeatStart, signal: AbortSignal) => Promise<ReviewSeatResult>;

export async function requestLocalReviewSeat(path: string, key: Buffer, input: LocalReviewSeatRequest, signal: AbortSignal,
  clock: ReviewSeatClock = reviewSeatClock): Promise<LocalReviewSeatResult> {
  const request = { ...input, type: REVIEW_SEAT_REQUEST, kind: "start", attempt: randomUUID() } as const;
  if (signal.aborted) return reviewSeatRefusal("canceled");
  try { serializeFrame(request); }
  catch (error: unknown) { return reviewSeatRefusal(error instanceof ReviewSeatRequestError ? error.code : "invalid-request"); }
  const stop = new AbortController();
  const deadline = clock.now() + Math.min(input.budgetMs, REVIEW_SEAT_BUDGET_MS);
  const cancelTimer = clock.after(deadline - clock.now(), () => stop.abort());
  const lifetime = AbortSignal.any([signal, stop.signal]);
  try {
    return await withSpawnRelayConnection(path, key, lifetime, async socket => {
      const budgetMs = Math.floor(deadline - clock.now() - REVIEW_SEAT_SETTLE_MS);
      if (budgetMs <= 0) return reviewSeatRefusal("expired");
      socket.write(serializeFrame({ ...request, budgetMs }) + "\n");
      const abort = () => socket.destroy();
      lifetime.addEventListener("abort", abort, { once: true });
      let text = "";
      try {
        for await (const chunk of socket.setEncoding("utf8") as AsyncIterable<string>) {
          text = (text + chunk).replace(/^\n+/u, "");
          if (Buffer.byteLength(text) > MAX_REVIEW_SEAT_REPLY_BYTES + 1) return reviewSeatRefusal("reply-too-large");
          if (!text.endsWith("\n")) continue;
          const frame = parseSidecarFrame(text.slice(0, -1));
          if (frame.type !== REVIEW_SEAT_REPLY || frame.requestId !== request.requestId || frame.fingerprint !== request.fingerprint ||
              frame.attempt !== request.attempt) return reviewSeatRefusal("invalid-reply");
          return frame.result.outcome === "upgrade" ? { ...frame.result, message: frame.result.nodeId === undefined ? "Upgrade Cairn" : `Upgrade Cairn on ${frame.result.nodeId}` } : frame.result;
        }
        return reviewSeatRefusal("unconfirmed");
      } finally { lifetime.removeEventListener("abort", abort); }
    });
  } catch (error: unknown) {
    return reviewSeatRefusal(signal.aborted ? "canceled" : stop.signal.aborted ? "expired"
      : error instanceof UplinkWireError || error instanceof SyntaxError ? "invalid-reply" : "unconfirmed");
  } finally { cancelTimer(); }
}

export async function startLocalReviewSeat(path: string, key: Buffer, call: CallSeat, signal?: AbortSignal): Promise<{ close(): Promise<void> }> {
  await prepareOwnerOnlySocket(path, "review-seat");
  const clients = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.on("error", () => socket.destroy());
    if (clients.size >= 4) { socket.destroy(); return; }
    const stop = new AbortController();
    socket.once("close", () => { clients.delete(socket); stop.abort(); });
    socket.once("end", () => socket.destroy());
    clients.add(socket);
    void (async () => {
      await authenticateLocalClient(socket, key);
      let frame;
      try { frame = parseConnectorFrame(await readLocalLine(socket, MAX_REVIEW_SEAT_REQUEST_BYTES + 1)); }
      catch (error: unknown) {
        if (error instanceof ReviewSeatRequestError) socket.end(serializeFrame(reviewSeatReply(error.pins, reviewSeatRefusal(error.code))) + "\n");
        else socket.destroy();
        return;
      }
      if (frame.type !== REVIEW_SEAT_REQUEST || frame.kind !== "start") { socket.destroy(); return; }
      socket.on("data", () => socket.destroy());
      socket.resume();
      const pulse = setInterval(() => socket.write("\n"), DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS);
      socket.once("close", () => clearInterval(pulse));
      try {
        const result = await call(frame, stop.signal);
        if (!socket.destroyed) socket.end(serializeFrame(reviewSeatReply(frame, result)) + "\n");
      } finally { clearInterval(pulse); }
    })().catch(() => socket.destroy());
  });
  await listenOwnerOnly(server, path, undefined, signal);
  return { close: async () => { for (const socket of clients) socket.destroy(); await closeServer(server); } };
}
