import { randomBytes, timingSafeEqual } from "node:crypto";
import { createConnection, createServer, type Socket } from "node:net";

const MESSAGE_LIMIT = 1_048_576;
const WORKER_CHANNEL_PATH = "CAIRN_WORKER_CHANNEL";
const WORKER_CHANNEL_TOKEN = "CAIRN_WORKER_TOKEN";

/** One JSON message per line, in both directions, over a channel that belongs to one run. */
export type WorkerChannel = Readonly<{
  send(message: unknown): void;
  /** Messages that arrived before the first listener are delivered to it in order. */
  receive(listener: (message: unknown) => void): void;
  /** Settles once either side has closed the channel. */
  closed: Promise<void>;
  close(): void;
}>;

/** The run's own pipe, alongside the guardian's owner and supervisor pipes. */
export const workerChannelPath = (runId: string): string => `\\\\.\\pipe\\cairn-atomic-${runId}-ipc`;

/** Frames `socket`; with `prove`, the first line must pass it before any message is read or sent. */
function frame(socket: Socket, prove?: (line: string) => boolean): Readonly<{ channel: WorkerChannel; proven: Promise<void> }> {
  const pending: unknown[] = [];
  let listener: ((message: unknown) => void) | undefined;
  let buffered = "";
  let open = prove === undefined;
  const proven = Promise.withResolvers<void>();
  if (open) proven.resolve();
  const closed = new Promise<void>((resolve) => socket.once("close", () => { proven.reject(new Error("Worker channel closed unproven")); resolve(); }));
  const deliver = (line: string): void => {
    if (!open) {
      if (!prove?.(line)) { socket.destroy(); return; }
      open = true;
      proven.resolve();
      return;
    }
    const message: unknown = JSON.parse(line);
    if (listener === undefined) pending.push(message); else listener(message);
  };
  socket.setEncoding("utf8");
  socket.on("error", () => undefined);
  socket.on("data", (chunk: string) => {
    buffered += chunk;
    try {
      for (let end = buffered.indexOf("\n"); end >= 0 && !socket.destroyed; end = buffered.indexOf("\n")) {
        if (end > MESSAGE_LIMIT) throw new Error("Worker channel message exceeds its limit");
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        deliver(line);
      }
      if (buffered.length > MESSAGE_LIMIT) throw new Error("Worker channel message exceeds its limit");
    } catch { socket.destroy(); }
  });
  proven.promise.catch(() => undefined);
  const channel: WorkerChannel = {
    send(message) {
      if (!open || socket.destroyed) throw new Error("Worker channel is not open");
      const line = JSON.stringify(message);
      if (line.length > MESSAGE_LIMIT) throw new Error("Worker channel message exceeds its limit");
      socket.write(`${line}\n`);
    },
    receive(next) {
      listener = next;
      for (const message of pending.splice(0)) next(message);
    },
    closed,
    close: () => { socket.end(); },
  };
  return { channel, proven: proven.promise };
}

/**
 * Listens on `path` for one connection, which must send the run's token first. A wrong token refuses the run;
 * later callers are closed unanswered, and nothing reaches a peer before it proves the token.
 */
export function openWorkerChannel(path: string): Readonly<{
  environment: Readonly<Record<string, string>>; listening: Promise<void>; accepted: Promise<WorkerChannel>; close(): void;
}> {
  const token = Buffer.from(randomBytes(32).toString("hex"));
  const server = createServer();
  server.maxConnections = 1;
  let active: Socket | undefined;
  const listening = new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.off("error", reject); resolve(); });
  });
  const accepted = new Promise<WorkerChannel>((resolve, reject) => {
    let taken = false;
    server.once("close", () => reject(new Error("Worker channel closed before the worker connected")));
    server.on("connection", (socket: Socket) => {
      if (taken) { socket.destroy(); return; }
      taken = true;
      active = socket;
      server.close();
      const offered = frame(socket, (line) => {
        const bytes = Buffer.from(line);
        const proven = bytes.length === token.length && timingSafeEqual(bytes, token);
        // Settled here, before the server's close event can settle it as a worker that never connected.
        if (!proven) reject(new Error("Worker channel refused its caller"));
        return proven;
      });
      offered.proven.then(() => resolve(offered.channel), reject);
    });
  });
  listening.catch(() => undefined);
  accepted.catch(() => undefined);
  return { environment: { [WORKER_CHANNEL_PATH]: path, [WORKER_CHANNEL_TOKEN]: token.toString() }, listening, accepted,
    close: () => { server.close(); active?.destroy(); } };
}

/** The worker's side: connects to the channel its environment names and proves the run's token. */
export function connectWorkerChannel(environment: NodeJS.ProcessEnv = process.env): Promise<WorkerChannel> {
  const path = environment[WORKER_CHANNEL_PATH], token = environment[WORKER_CHANNEL_TOKEN];
  if (!path || !token) return Promise.reject(new Error("Worker channel is not configured"));
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.off("error", reject);
      socket.write(`${token}\n`);
      resolve(frame(socket).channel);
    });
  });
}
