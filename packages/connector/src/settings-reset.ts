// The state directory is owned by this uid with mode 0700; same-uid processes are trusted, and the node lock excludes a second connector.
import { createServer, type Socket } from "node:net";
import { closeServer, listenOwnerOnly, prepareOwnerOnlySocket } from "./local-socket.ts";

const MAX_REQUEST_BYTES = 16_384;
const RESET_KEY_PATTERN = /^(?:MODEL|EFFORT|POOL)_[A-Z][A-Z0-9_]*$/u;

export type SettingsResetServerOptions = Readonly<{
  socketPath: string;
  reset: (key: string) => Promise<unknown>;
  chmod?: (path: string, mode: number) => Promise<void>;
}>;

export async function startSettingsResetServer(
  options: SettingsResetServerOptions,
): Promise<Readonly<{ close(): Promise<void> }>> {
  await prepareOwnerOnlySocket(options.socketPath, "reset");
  const clients = new Set<Socket>();
  const resets = new Set<Promise<void>>();
  let stopping = false;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => socket.destroy());
    if (stopping) {
      socket.destroy();
      return;
    }
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    let requestBytes = Buffer.alloc(0);
    let requested = false;
    const fail = (): void => {
      requested = true;
      socket.end(`${JSON.stringify({ ok: false, error: "reset-failed" })}\n`);
    };
    socket.on("data", (chunk: Buffer) => {
      if (requested) return;
      if (requestBytes.length + chunk.length > MAX_REQUEST_BYTES) {
        fail();
        return;
      }
      requestBytes = Buffer.concat([requestBytes, chunk]);
      const newline = requestBytes.indexOf(10);
      if (newline === -1) return;
      let key: string;
      try {
        if (requestBytes.subarray(newline + 1).toString("utf8").trim() !== "") throw new Error();
        const request: unknown = JSON.parse(requestBytes.subarray(0, newline).toString("utf8"));
        if (typeof request !== "object" || request === null || Array.isArray(request)) throw new Error();
        const fields = request as Record<string, unknown>;
        if (Object.keys(fields).length !== 1 || typeof fields.key !== "string"
          || (fields.key !== "all" && !RESET_KEY_PATTERN.test(fields.key))) throw new Error();
        key = fields.key;
      } catch {
        fail();
        return;
      }
      requested = true;
      const reset = Promise.resolve().then(async () => {
        try {
          if (stopping) throw new Error();
          const result = await options.reset(key);
          if (result === undefined) throw new Error();
          if (!socket.destroyed) socket.end(`${JSON.stringify({ ok: true, result })}\n`);
        } catch {
          if (!socket.destroyed) socket.end(`${JSON.stringify({ ok: false, error: "reset-failed" })}\n`);
        }
      });
      resets.add(reset);
      void reset.finally(() => resets.delete(reset));
    });
    socket.on("end", () => {
      if (!requested) fail();
    });
  });
  await listenOwnerOnly(server, options.socketPath, options.chmod);
  let closePromise: Promise<void> | undefined;
  return {
    close: () => {
      closePromise ??= (async () => {
        stopping = true;
        for (const socket of clients) socket.destroy();
        await Promise.all(resets);
        await closeServer(server);
      })();
      return closePromise;
    },
  };
}
