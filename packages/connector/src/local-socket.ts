// A local socket for this user's processes. On Unix it is owner-only: mode 0600 in a 0700 directory
// this uid owns. On Windows it is a named pipe and rests on the pipe's default access; no ACL is set.
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { connect, type Server, type Socket } from "node:net";
import { dirname } from "node:path";

// sun_path holds 104 bytes on macOS, including the terminating NUL.
const MAX_UNIX_SOCKET_PATH_BYTES = 103;
const SOCKET_PROBE_TIMEOUT_MS = 250;

/** Error names are `<prefix>-socket-path-too-long`, `<prefix>-directory-refused` and `<prefix>-socket-exists`. */
export async function prepareOwnerOnlySocket(socketPath: string, errorPrefix: string): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  if (Buffer.byteLength(socketPath, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES) {
    throw localSocketError(`${errorPrefix}-socket-path-too-long`, socketPath);
  }
  const directory = dirname(socketPath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryStatus = await lstat(directory);
  if (!directoryStatus.isDirectory()
    || (typeof process.getuid === "function" && directoryStatus.uid !== process.getuid())) {
    throw localSocketError(`${errorPrefix}-directory-refused`, socketPath);
  }
  await chmod(directory, 0o700);
  try {
    const previous = await lstat(socketPath);
    if (!previous.isSocket() || typeof process.getuid !== "function" || previous.uid !== process.getuid()) {
      throw localSocketError(`${errorPrefix}-socket-exists`, socketPath);
    }
    await requireInactiveSocket(socketPath, errorPrefix);
    // The node lock keeps recovery and binding inside one connector's ownership.
    await unlink(socketPath);
  } catch (error: unknown) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

/** Binds and, on Unix, narrows the socket to its owner; a socket that cannot be narrowed is closed again. */
export async function listenOwnerOnly(
  server: Server,
  socketPath: string,
  chmodSocket: (path: string, mode: number) => Promise<void> = chmod,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolveListening, rejectListening) => {
    let cancelling = false;
    const cleanup = (): void => {
      server.off("error", rejectWithPath);
      server.off("listening", listening);
      signal?.removeEventListener("abort", cancel);
    };
    const rejectWithPath = (error: Error): void => {
      if (cancelling) return;
      cleanup();
      rejectListening(withSocketPath(error, socketPath));
    };
    const listening = (): void => { cleanup(); resolveListening(); };
    const cancel = (): void => {
      if (cancelling) return;
      cancelling = true;
      server.off("listening", listening);
      const reason: unknown = signal?.reason;
      const aborted = reason instanceof Error ? reason : new Error("Local socket bind cancelled", { cause: reason });
      const finish = (error?: unknown): void => {
        cleanup();
        rejectListening(error === undefined || hasCode(error, "ERR_SERVER_NOT_RUNNING")
          ? aborted : new AggregateError([aborted, error], "local socket cleanup failed"));
      };
      void closeServer(server).then(() => finish(), finish);
    };
    server.on("error", rejectWithPath);
    server.once("listening", listening);
    try { server.listen(socketPath); }
    catch (error) {
      cleanup();
      rejectListening(error instanceof Error ? error : new Error("Local socket bind failed", { cause: error }));
      return;
    }
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
  try {
    signal?.throwIfAborted();
    if (process.platform !== "win32") await chmodSocket(socketPath, 0o600);
    signal?.throwIfAborted();
  } catch (error: unknown) {
    try {
      await closeServer(server);
    } catch (closeError: unknown) {
      throw new AggregateError([error, closeError], "local socket cleanup failed", { cause: closeError });
    }
    throw error;
  }
}

export async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolveClosed, rejectClosed) => {
    server.close((error) => error === undefined ? resolveClosed() : rejectClosed(error));
  });
}

async function requireInactiveSocket(socketPath: string, errorPrefix: string): Promise<void> {
  await new Promise<void>((resolveInactive, rejectInactive) => {
    const probe = connect(socketPath);
    const refuse = (): void => {
      probe.destroy();
      rejectInactive(localSocketError(`${errorPrefix}-socket-exists`, socketPath));
    };
    probe.once("connect", refuse);
    probe.setTimeout(SOCKET_PROBE_TIMEOUT_MS, refuse);
    probe.once("error", (error: Error) => {
      probe.destroy();
      if (hasCode(error, "ECONNREFUSED")) resolveInactive();
      else rejectInactive(withSocketPath(error, socketPath));
    });
  });
}

function localSocketError(message: string, socketPath: string): Error {
  return Object.assign(new Error(message), { path: socketPath });
}

function withSocketPath<Failure>(error: Failure, socketPath: string): Failure {
  if (error instanceof Error && !("path" in error)) Object.assign(error, { path: socketPath });
  return error;
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function deriveLaneStartKey(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "", "cairn-lane-start-v1", 32));
}

/** The peer closed or failed before a whole line arrived, as opposed to a timeout or a bad line. */
class LocalSocketClosed extends Error {}

/** The listener closed before sending its first line, which is how it turns away a client over its limit. */
export class LocalListenerDropped extends Error {}

export function readLocalLine(socket: Socket, limit: number, signal = AbortSignal.timeout(10_000),
  consumeInterim?: (line: string) => boolean): Promise<string> {
  return new Promise((resolveLine, rejectLine) => {
    let bytes = Buffer.alloc(0);
    const finish = (error?: Error, line?: string): void => {
      socket.pause();
      socket.off("data", data); socket.off("error", failed); socket.off("end", ended); socket.off("close", ended);
      signal.removeEventListener("abort", aborted);
      if (error !== undefined) rejectLine(error); else resolveLine(line!);
    };
    const failed = (): void => finish(new LocalSocketClosed("local-socket-failed"));
    const ended = (): void => finish(new LocalSocketClosed("local-socket-ended"));
    const aborted = (): void => finish(new Error("local-socket-timeout"));
    const data = (chunk: Buffer): void => {
      if (consumeInterim === undefined && bytes.length + chunk.length > limit) { finish(new Error("local-socket-too-large")); return; }
      bytes = Buffer.concat([bytes, chunk]);
      let newline = bytes.indexOf(10);
      while (newline >= 0 && newline < limit) {
        const line = bytes.subarray(0, newline).toString("utf8");
        if (consumeInterim?.(line) !== true) {
          if (newline !== bytes.length - 1) finish(new Error("local-socket-extra-bytes"));
          else finish(undefined, line);
          return;
        }
        bytes = bytes.subarray(newline + 1);
        newline = bytes.indexOf(10);
      }
      if (bytes.length > limit) finish(new Error("local-socket-too-large"));
    };
    socket.on("data", data); socket.once("error", failed); socket.once("end", ended); socket.once("close", ended);
    signal.addEventListener("abort", aborted, { once: true });
    // A closed socket emits nothing more, even with bytes still buffered; an ended one has none left.
    if (signal.aborted) aborted(); else if (socket.destroyed || socket.readableEnded) ended(); else socket.resume();
  });
}

const laneStartDomain = "cairn-lane-start-v1";
type LocalNonces = { client: string; server: string };

function localProof(key: Buffer, domain: string, role: string, client: string, server: string): string {
  return createHmac("sha256", key).update(`${domain}\n${role}\n${client}\n${server}`).digest("hex");
}
function verifyLocalProof(actual: string | undefined, expected: string, label: string): void {
  if (actual === undefined || !/^[a-f0-9]{64}$/u.test(actual) || !timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"))) throw new Error(`local-auth-${label}-proof`);
}

export function authenticateLocalServer(socket: Socket, key: Buffer, signal?: AbortSignal): Promise<void>;
export function authenticateLocalServer(socket: Socket, key: Buffer, signal: AbortSignal | undefined, domain: string): Promise<LocalNonces>;
export async function authenticateLocalServer(socket: Socket, key: Buffer, signal?: AbortSignal, domain?: string): Promise<LocalNonces | void> {
  const protocol = domain ?? laneStartDomain;
  const client = randomBytes(32).toString("hex");
  socket.write(`${protocol} client ${client}\n`);
  const hello = await readLocalLine(socket, 1024, signal).catch((error: unknown) => {
    throw error instanceof LocalSocketClosed ? new LocalListenerDropped(error.message, { cause: error }) : error;
  });
  const fields = hello.split(" ");
  const server = fields[2];
  if (fields.length !== 4 || fields[0] !== protocol || fields[1] !== "server" || !server || !/^[a-f0-9]{64}$/u.test(server)) throw new Error("local-auth-server-invalid");
  verifyLocalProof(fields[3], localProof(key, protocol, "server", client, server), "server");
  socket.write(`client-proof ${localProof(key, protocol, "client", client, server)}\n`);
  const ready = await readLocalLine(socket, 1024, signal);
  if (domain !== undefined) verifyLocalProof(ready, localProof(key, protocol, "ready", client, server), "ready");
  else if (ready !== "ready") throw new Error("local-auth-not-ready");
  if (domain !== undefined) return { client, server };
  return undefined;
}

export function authenticateLocalClient(socket: Socket, key: Buffer, signal?: AbortSignal): Promise<void>;
export function authenticateLocalClient(socket: Socket, key: Buffer, signal: AbortSignal | undefined, domain: string, proofDeadline?: () => AbortSignal): Promise<LocalNonces>;
export async function authenticateLocalClient(socket: Socket, key: Buffer, signal?: AbortSignal, domain?: string, proofDeadline?: () => AbortSignal): Promise<LocalNonces | void> {
  const protocol = domain ?? laneStartDomain;
  const fields = (await readLocalLine(socket, 1024, signal)).split(" ");
  const client = fields[2];
  if (fields.length !== 3 || fields[0] !== protocol || fields[1] !== "client" || !client || !/^[a-f0-9]{64}$/u.test(client)) throw new Error("local-auth-client-invalid");
  const server = randomBytes(32).toString("hex");
  socket.write(`${protocol} server ${server} ${localProof(key, protocol, "server", client, server)}\n`);
  const proof = (await readLocalLine(socket, 1024, proofDeadline?.() ?? signal)).split(" ");
  if (proof.length !== 2 || proof[0] !== "client-proof") throw new Error("local-auth-client-invalid");
  verifyLocalProof(proof[1], localProof(key, protocol, "client", client, server), "client");
  const ready = domain === undefined ? "ready" : localProof(key, protocol, "ready", client, server);
  socket.write(`${ready}\n`);
  if (domain !== undefined) return { client, server };
  return undefined;
}
