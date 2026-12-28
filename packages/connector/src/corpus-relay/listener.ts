/*
 * The machine's corpus relay socket: one JSON request line per connection, one reply line back.
 * Owner-only on Unix; on Windows it rests on the named pipe's default access (local-socket.ts).
 */
import { createServer, type Socket } from "node:net";
import {
  CORPUS_RELAY_LOCAL_VERSION,
  MAX_CORPUS_RELAY_REQUEST_BYTES,
  MAX_CORPUS_REQUESTS_PER_MACHINE,
  parseCorpusRelayLocalRequest,
  parseCorpusReadLocalRequest,
  serializeCorpusReadLocalReply,
  type CorpusReadLocalRequest,
  type CorpusReadLocalReply,
  type CorpusRelayLocalErrorCode,
  type CorpusRelayLocalReply,
  type CorpusRelayLocalRequest,
} from "@cairn/contract/fleet";
import { closeServer, listenOwnerOnly, prepareOwnerOnlySocket } from "../local-socket.ts";
import type { UplinkTimer } from "../uplink/socket.ts";

const DEFAULT_REQUEST_DEADLINE_MS = 10_000;
const DEFAULT_REPLY_FLUSH_DEADLINE_MS = 5_000;
// A refusal can quote caller text (an unknown field name), so the quoted reason is cut to this length.
const MAX_REFUSAL_REASON_CHARACTERS = 200;

const systemTimer: UplinkTimer = {
  setTimeout: (callback, delayMilliseconds) => setTimeout(callback, delayMilliseconds),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export type CorpusRelayListenerOptions = Readonly<{
  socketPath: string;
  relay: (request: CorpusRelayLocalRequest) => Promise<CorpusRelayLocalReply>;
  readRelay?: (request: CorpusReadLocalRequest) => Promise<CorpusReadLocalReply>;
  maxRequestBytes?: number;
  maxConnections?: number;
  /** How long a connection may take to send its full request line before it is refused and closed. */
  requestDeadlineMs?: number;
  /** How long a reply may take to flush before the socket is destroyed anyway. */
  replyFlushDeadlineMs?: number;
  timer?: UplinkTimer;
  onDiagnostic?: (message: string, error?: unknown) => void;
  chmod?: (path: string, mode: number) => Promise<void>;
}>;

function refusal(code: CorpusRelayLocalErrorCode, message: string): CorpusRelayLocalReply {
  return { relay: CORPUS_RELAY_LOCAL_VERSION, sent: false, result: { outcome: "error", code, message } };
}

function replyLine(reply: CorpusRelayLocalReply | CorpusReadLocalReply): string {
  return `${"type" in reply ? serializeCorpusReadLocalReply(reply) : JSON.stringify(reply)}\n`;
}

export async function startCorpusRelayListener(
  options: CorpusRelayListenerOptions,
): Promise<Readonly<{ close(): Promise<void> }>> {
  const maxRequestBytes = options.maxRequestBytes ?? MAX_CORPUS_RELAY_REQUEST_BYTES;
  const maxConnections = options.maxConnections ?? MAX_CORPUS_REQUESTS_PER_MACHINE;
  const requestDeadlineMs = options.requestDeadlineMs ?? DEFAULT_REQUEST_DEADLINE_MS;
  const replyFlushDeadlineMs = options.replyFlushDeadlineMs ?? DEFAULT_REPLY_FLUSH_DEADLINE_MS;
  const timer = options.timer ?? systemTimer;
  await prepareOwnerOnlySocket(options.socketPath, "corpus-relay");
  const clients = new Set<Socket>();
  let stopping = false;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => socket.destroy());
    if (stopping) {
      socket.destroy();
      return;
    }
    const overloaded = clients.size >= maxConnections;
    // Tracked even when refused, so close() can destroy a refused socket the client never ends.
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    // Destroyed once the reply is flushed: with allowHalfOpen, end() alone keeps the slot until the peer closes.
    // A peer that never reads would stop the flush, so the flush deadline destroys it regardless.
    const reply = (answerLine: CorpusRelayLocalReply | CorpusReadLocalReply): void => {
      if (socket.destroyed) return;
      const flushDeadline = timer.setTimeout(() => socket.destroy(), replyFlushDeadlineMs);
      socket.once("close", () => timer.clearTimeout(flushDeadline));
      socket.end(replyLine(answerLine), () => socket.destroy());
    };
    if (overloaded) {
      // Closing while the client still writes fails its write, and it never reads why: the request is read and dropped.
      const flushDeadline = timer.setTimeout(() => socket.destroy(), replyFlushDeadlineMs);
      socket.once("close", () => timer.clearTimeout(flushDeadline));
      socket.resume();
      socket.end(replyLine(refusal("input-overloaded", "Too many corpus requests are waiting on this machine. Nothing was sent.")));
      return;
    }
    let requestBytes = Buffer.alloc(0);
    let answered = false;
    const answer = (answerLine: CorpusRelayLocalReply): void => {
      answered = true;
      timer.clearTimeout(deadline);
      socket.pause();
      reply(answerLine);
    };
    const deadline = timer.setTimeout(() => {
      if (!answered) answer(refusal("validation-failed", `No full request arrived within ${String(requestDeadlineMs)} ms. Nothing was sent.`));
    }, requestDeadlineMs);
    socket.once("close", () => timer.clearTimeout(deadline));
    socket.on("data", (chunk: Buffer) => {
      if (answered) return;
      if (requestBytes.length + chunk.length > maxRequestBytes) {
        answer(refusal("validation-failed", `The request is over ${String(maxRequestBytes)} bytes. Nothing was sent.`));
        return;
      }
      requestBytes = Buffer.concat([requestBytes, chunk]);
      const newline = requestBytes.indexOf(10);
      if (newline === -1) return;
      let request: CorpusRelayLocalRequest | CorpusReadLocalRequest;
      try {
        if (requestBytes.subarray(newline + 1).toString("utf8").trim() !== "") {
          throw new Error("Only one request is allowed per connection");
        }
        const text = requestBytes.subarray(0, newline).toString("utf8");
        const frame: unknown = JSON.parse(text);
        request = typeof frame === "object" && frame !== null && "type" in frame && frame.type === "connector.corpus.read"
          ? parseCorpusReadLocalRequest(text) : parseCorpusRelayLocalRequest(text);
      } catch (error: unknown) {
        const reason = (error instanceof Error ? error.message : String(error)).slice(0, MAX_REFUSAL_REASON_CHARACTERS);
        answer(refusal("validation-failed", `${reason}. Nothing was sent.`));
        return;
      }
      // A full request stops the deadline, so a slow relay is never cut off.
      answered = true;
      timer.clearTimeout(deadline);
      socket.pause();
      const pending = "type" in request
        ? options.readRelay?.(request) ?? Promise.reject(new Error("Corpus read relay unavailable"))
        : options.relay(request);
      void pending.then(reply, (error: unknown) => {
        options.onDiagnostic?.("type" in request ? `corpus read relay for ${request.requestId} failed` : `corpus relay for ${request.operationId} failed`, error);
        reply(refusal("internal", "type" in request ? "The connector could not complete the read." : "The connector failed before sending the write. Nothing was sent."));
      });
    });
    socket.on("end", () => {
      if (!answered) answer(refusal("validation-failed", "The request ended without a newline. Nothing was sent."));
    });
  });
  await listenOwnerOnly(server, options.socketPath, options.chmod);
  let closePromise: Promise<void> | undefined;
  return {
    close: () => {
      // Relays in flight are not awaited: the connector's own stop closes their link, which settles them.
      closePromise ??= (async () => {
        stopping = true;
        for (const socket of clients) socket.destroy();
        await closeServer(server);
      })();
      return closePromise;
    },
  };
}
