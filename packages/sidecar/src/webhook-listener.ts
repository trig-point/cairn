import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { WEBHOOK_LISTENER_LIMITS } from "@cairn/contract/config";
import { LOOPBACK_BIND_HOST } from "@cairn/contract/install-config";

/** Larger than the notification listener's limit because a Linear issue payload carries its whole description. */
export const WEBHOOK_BODY_BYTES = 512 * 1024;

/** A sender's verdict on a POST to its exact path whose body fit the bounds. Only the status reaches the sender. */
export type WebhookReply = Readonly<{ status: number; reason: string }>;
export type WebhookRoute = (headers: IncomingHttpHeaders, body: Buffer) => WebhookReply;

/**
 * Listens on LOOPBACK_BIND_HOST only. A request reaches a route only as a POST to that route's exact path, query included;
 * every other path and method gets a bare 404. Each reply closes the connection.
 */
export async function startWebhookListener(options: Readonly<{
  port: number;
  routes: ReadonlyMap<string, WebhookRoute>;
  log: (line: string) => void;
  schedule?: (callback: () => void, milliseconds: number) => () => void;
}>): Promise<Readonly<{ port: number; close: () => Promise<void> }>> {
  const limits = WEBHOOK_LISTENER_LIMITS;
  const sockets = new Set<Socket>();
  const schedule = options.schedule ?? ((callback, milliseconds) => {
    const timer = setTimeout(callback, milliseconds);
    return () => clearTimeout(timer);
  });
  const server = createServer({ maxHeaderSize: limits.headerBytes }, (request, response) => {
    const path = request.url ?? "";
    const route = request.method === "POST" ? options.routes.get(path) : undefined;
    if (route === undefined) { reply(response, 404); return; }
    void readBody(request).then((body) => {
      if (body === undefined) { options.log(`Webhook ${path}: 413 body-too-large`); reply(response, 413); return; }
      if (request.aborted || response.destroyed) return;
      const verdict = route(request.headers, body);
      options.log(`Webhook ${path}: ${verdict.status} ${verdict.reason}`);
      reply(response, verdict.status);
    }).catch((error: unknown) => {
      options.log(`Webhook ${path}: 503 ${error instanceof Error ? error.message : String(error)}`);
      if (!response.headersSent && !response.destroyed) reply(response, 503);
    });
  });
  server.maxConnections = limits.connections;
  server.maxRequestsPerSocket = 1;
  server.requestTimeout = limits.requestMilliseconds;
  server.headersTimeout = limits.requestMilliseconds;
  server.keepAliveTimeout = 1;
  server.on("connection", (socket) => {
    if (sockets.size >= limits.connections) { socket.destroy(); return; }
    sockets.add(socket);
    const cancelDeadline = schedule(() => socket.destroy(), limits.requestMilliseconds);
    socket.once("close", () => { cancelDeadline(); sockets.delete(socket); });
    socket.on("error", () => undefined);
  });
  server.on("clientError", (_error, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, LOOPBACK_BIND_HOST, () => { server.removeListener("error", reject); resolve(); });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("webhook-listener-unavailable");
  return {
    port: address.port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error === undefined ? resolve() : reject(error));
      for (const socket of sockets) socket.destroy();
    }),
  };
}

/** The whole body, or undefined once it passes the byte bound, declared or actual. */
async function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
  const limit = WEBHOOK_BODY_BYTES;
  if (Number(request.headers["content-length"] ?? 0) > limit) return undefined;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    bytes += buffer.length;
    if (bytes > limit) return undefined;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function reply(response: ServerResponse, status: number): void {
  response.writeHead(status, { Connection: "close", "Content-Length": "0" });
  response.end();
}
