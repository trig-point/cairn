import { createServer, type Server } from "node:net";

/**
 * The one line a stop sends down a task program's stop pipe. Windows has no SIGTERM a scheduled task
 * can deliver, so `stopTaskJobLines` writes this line before it ends the task's job.
 */
export const WINDOWS_STOP_REQUEST = "cairn:stop\n";

/** Every stop pipe's path up to the pid; the C# sender in `windows-job.ts` builds its path from it too. */
export const WINDOWS_STOP_PIPE_PREFIX = String.raw`\\.\pipe\cairn-stop-`;

/** The pipe a program with this pid listens on; keyed by pid so the stop can check the server's pid. */
export function windowsStopPipePath(pid: number): string {
  return `${WINDOWS_STOP_PIPE_PREFIX}${String(pid)}`;
}

export type WindowsStopListener = Readonly<{
  /** Stops listening; safe to call more than once. */
  close(): void;
  /** The listening server, for observing accepted connections; it never holds the event loop. */
  server: Server;
}>;

export type WindowsStopListenerOptions = Readonly<{
  /** Defaults to this process's pid pipe; tests pass a socket path of their own. */
  path?: string;
  /** Where a failed listen is reported; the process keeps running without the pipe. */
  log?: (line: string) => void;
}>;

const REQUEST = Buffer.from(WINDOWS_STOP_REQUEST, "utf8");

/**
 * Listens for the stop request and calls `stop` for each full request line. `stop` must be the same
 * idempotent function the SIGTERM handler calls, and it must call `close` on the returned listener.
 * Neither the server nor an accepted client keeps the process alive.
 */
export function listenForWindowsStop(stop: () => void, options: WindowsStopListenerOptions = {}): WindowsStopListener {
  const log = options.log ?? ((line: string) => { process.stderr.write(line); });
  const server = createServer((socket) => {
    socket.unref();
    socket.on("error", () => { socket.destroy(); });
    let received = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk.subarray(0, REQUEST.length + 1 - received.length)]);
      if (received.length < REQUEST.length) return;
      const requested = received.length === REQUEST.length && received.equals(REQUEST);
      socket.destroy();
      if (requested) stop();
    });
    socket.on("end", () => { socket.destroy(); });
  });
  server.on("error", (error: Error) => {
    try { log(`cairn: stop pipe unavailable, so a Windows stop ends this process without a drain: ${error.message}\n`); } catch { /* Logging must not end the process. */ }
  });
  server.listen(options.path ?? windowsStopPipePath(process.pid));
  server.unref();
  let closed = false;
  return {
    server,
    close: () => {
      if (closed) return;
      closed = true;
      server.close();
    },
  };
}
