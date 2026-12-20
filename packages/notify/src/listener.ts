import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { WEBHOOK_LISTENER_LIMITS as listenerLimits, type NotificationSettings } from "@cairn/contract/config";
import { applyRules, notificationEventSchema, type NotificationSource } from "./event.ts";
import { isInboxZeroRefusal, sourceInput } from "./inbox-zero.ts";
import { NOTIFICATION_LIMITS as limits } from "./limits.ts";
import type { LogNotification } from "./log.ts";
import type { NotificationStore } from "./store.ts";

const WEBHOOK_PATH_PREFIX = "/webhooks/";

function authorized(actual: string | undefined, expected: string): boolean {
  const hash = (value: string): Buffer => createHash("sha256").update(value).digest();
  return timingSafeEqual(hash(actual ?? ""), hash(`Bearer ${expected}`)) && actual !== undefined;
}

export async function startNotificationListener(options: Readonly<{
  config: NotificationSettings;
  store: NotificationStore;
  log: LogNotification;
  wake: () => void;
  now?: () => number;
  schedule?: (callback: () => void, milliseconds: number) => () => void;
}>): Promise<Readonly<{ port: number; close: () => Promise<void> }>> {
  const sockets = new Set<Socket>();
  const { config, store, log } = options;
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? ((callback, milliseconds) => {
    const timer = setTimeout(callback, milliseconds);
    return () => clearTimeout(timer);
  });
  const server = createServer({ maxHeaderSize: listenerLimits.headerBytes }, (request, response) => {
    const source = request.url?.slice(WEBHOOK_PATH_PREFIX.length);
    if (!request.url?.startsWith(WEBHOOK_PATH_PREFIX) || !isSource(source)) {
      reply(response, 404, "unknown-source"); return;
    }
    const secret = config.sources[source];
    const webhookSecrets = request.headersDistinct?.["x-webhook-secret"];
    const webhookSecret = webhookSecrets?.length === 1 ? webhookSecrets[0] : undefined;
    const authorization = source === "email"
      ? webhookSecret === undefined ? undefined : `Bearer ${webhookSecret}`
      : request.headers.authorization;
    if (secret === undefined || !authorized(authorization, secret.reveal())) {
      log({ source, decision: "unauthorized", attempt: 0, status: 401 });
      reply(response, 401, "unauthorized"); return;
    }
    if (request.method !== "POST") { reply(response, 405, "method-not-allowed"); return; }
    if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
      reply(response, 415, "json-required"); return;
    }
    void handleBody(request, response, source).catch(() => {
      if (request.aborted) { log({ source, decision: "request-aborted", attempt: 0, status: "closed" }); return; }
      log({ source, decision: "state-unavailable", attempt: 0, status: 503 });
      if (!response.headersSent) reply(response, 503, "state-unavailable");
    });
  });
  server.maxConnections = listenerLimits.connections;
  server.maxRequestsPerSocket = 1;
  server.requestTimeout = listenerLimits.requestMilliseconds;
  server.headersTimeout = listenerLimits.requestMilliseconds;
  server.keepAliveTimeout = 1;
  server.on("connection", (socket) => {
    if (sockets.size >= listenerLimits.connections) { socket.destroy(); return; }
    sockets.add(socket);
    const cancelDeadline = schedule(() => socket.destroy(), listenerLimits.requestMilliseconds);
    socket.once("close", () => { cancelDeadline(); sockets.delete(socket); });
    socket.on("error", () => undefined);
  });
  server.on("clientError", (_error, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.bindHost, () => { server.removeListener("error", reject); resolve(); });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("notification-listener-unavailable");
  return {
    port: address.port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error === undefined ? resolve() : reject(error));
      for (const socket of sockets) socket.destroy();
    }),
  };

  async function handleBody(request: IncomingMessage, response: ServerResponse, source: NotificationSource): Promise<void> {
    const declared = request.headers["content-length"];
    if (declared !== undefined && Number(declared) > limits.bodyBytes) {
      log({ source, decision: "body-too-large", attempt: 0, status: 413 });
      reply(response, 413, "body-too-large"); return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      bytes += buffer.length;
      if (bytes > limits.bodyBytes) {
        log({ source, decision: "body-too-large", attempt: 0, status: 413 });
        reply(response, 413, "body-too-large"); return;
      }
      chunks.push(buffer);
    }
    if (request.aborted || response.destroyed) return;
    let parsed: unknown;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { log({ source, decision: "malformed-event", attempt: 0, status: 400 }); reply(response, 400, "malformed-event"); return; }
    const input = sourceInput(source, parsed);
    if (isInboxZeroRefusal(input)) {
      log({ source, decision: "invalid-event", reason: input.reason, attempt: 0, status: 400 });
      reply(response, 400, "invalid-event"); return;
    }
    const reading = notificationEventSchema.safeParse(input);
    if (!reading.success || reading.data.source !== source) {
      log({ source, decision: "invalid-event", attempt: 0, status: 400 }); reply(response, 400, "invalid-event"); return;
    }
    const decision = applyRules(reading.data, config.keywords);
    if (!decision.pass) {
      log({ source, decision: decision.reason, attempt: 0, status: 422 });
      reply(response, 422, decision.reason); return;
    }
    const queued = store.enqueue(reading.data, now());
    const status = queued === "queued" ? 202 : queued === "queue-full" || queued === "duplicate-capacity" ? 503 : 409;
    log({ source, decision: queued === "queued" ? decision.rule : queued, attempt: 0, status: queued === "queued" ? "queued" : status });
    reply(response, status, queued);
    if (queued === "queued") options.wake();
  }
}

function reply(response: ServerResponse, status: number, reason: string): void {
  response.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
  response.end(JSON.stringify({ status: reason }));
}

function isSource(value: string | undefined): value is NotificationSource {
  return value === "email" || value === "slack" || value === "discord";
}
