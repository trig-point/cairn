import { createServer, request, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { PAID_KEY_PREFIX, paidKeyName } from "@cairn/contract";
import { transportDebugEnabled } from "@cairn/host-service";

/** A request carries the whole conversation, images included. */
export const PAID_CODEX_BODY_LIMIT = 32 * 1024 * 1024;
const MODEL_LIST_LIMIT = 1024 * 1024;
const TARGET = /^\/paid\/([^/]+)(\/v1\/.+)$/u;
/** The method a paid Codex path takes on the balancer; undefined for any other path. The gateway's end of a relay stream asks this too. */
export function paidCodexMethod(path: string): "GET" | "POST" | undefined {
  return path === "/v1/models" ? "GET" : path === "/v1/responses" || path === "/v1/responses/compact" ? "POST" : undefined;
}
/** Headers of the lane's own connection or credential, which are not passed on. */
const DROPPED = new Set(["authorization", "x-api-key", "x-goog-api-key", "proxy-authorization", "host", "connection", "keep-alive", "content-length",
  "transfer-encoding", "expect", "upgrade", "te", "trailer", "accept-encoding", "cookie"]);

function refuse(incoming: IncomingMessage, response: ServerResponse, status: number, detail: string): void {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) return void response.destroy();
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" });
  response.end(detail);
  incoming.resume();
}

/** The body as sent on: written again from what was checked, so the balancer can't read a second model name. */
export function checkedBody(raw: Buffer, prefix: string): string | undefined {
  let body: unknown;
  try { body = JSON.parse(raw.toString("utf8")); }
  catch (error: unknown) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const model = (body as { model?: unknown } | null)?.model;
  return typeof model === "string" && model.startsWith(prefix) ? JSON.stringify(body) : undefined;
}

/** Only this key's names leave the balancer's model list. A failure's message names its cause and quotes nothing of the answer. */
async function ownModels(reply: IncomingMessage, name: string): Promise<string> {
  const raw = await read(reply, MODEL_LIST_LIMIT).catch((error: unknown) => { throw new Error("broken off", { cause: error }); });
  if (reply.statusCode !== 200) throw new Error(`status ${String(reply.statusCode)}`);
  if (raw === undefined) throw new Error("too large");
  const prefix = `${PAID_KEY_PREFIX}${name}/`;
  let list: { data?: unknown } | null;
  try { list = JSON.parse(raw.toString("utf8")) as { data?: unknown } | null; }
  catch (error: unknown) { throw new Error("not JSON", { cause: error }); }
  if (!Array.isArray(list?.data)) throw new Error("no model list");
  const data = (list.data as { id?: unknown }[]).filter(model => typeof model.id === "string" && model.id.startsWith(prefix));
  return JSON.stringify({ object: "list", data });
}

/** Read to its end even past the limit: a stream left early closes the connection before the refusal arrives. */
export async function read(stream: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
    else chunks.length = 0;
  }
  return size <= limit ? Buffer.concat(chunks) : undefined;
}

/**
 * The one port of the paid Codex lanes, at /paid/<name>/v1. It passes a model request only when its model
 * name carries that key's prefix, and the model list only with that key's names. Everything else is refused.
 */
export function createPaidCodexServer(upstreamPort: number, readKey: () => string | undefined) {
  const server = createServer({ maxHeaderSize: 16 * 1024 }, (incoming, response) => {
    incoming.on("error", () => undefined);
    forward(incoming, response).catch((error: unknown) => {
      refuse(incoming, response, 502, `Paid Codex request failed (${(error as NodeJS.ErrnoException).code ?? "unreadable"})`);
    });
  });
  const cut = (_incoming: IncomingMessage, socket: { on: (event: "error", listener: () => void) => unknown; destroy: () => void }): void => {
    socket.on("error", () => undefined);
    socket.destroy();
  };
  server.on("connect", cut);
  server.on("upgrade", cut);

  async function forward(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const [target = ""] = (incoming.url ?? "").split("?", 1);
    const [, name = "", path = ""] = TARGET.exec(target) ?? [];
    const method = paidCodexMethod(path);
    const listing = method === "GET";
    if (method === undefined || !paidKeyName.safeParse(name).success || incoming.method !== method) {
      return refuse(incoming, response, 403, "Paid Codex request refused");
    }
    // A web page can send here without asking first; Codex never sends an origin.
    if (incoming.headers.origin !== undefined) return refuse(incoming, response, 403, "Paid Codex request refused");
    if (incoming.headers["content-encoding"] !== undefined) return refuse(incoming, response, 415, "Paid Codex request is encoded");
    if (transportDebugEnabled()) return refuse(incoming, response, 503, "Disable NODE_DEBUG for a paid key");
    const key = readKey();
    if (key === undefined) return refuse(incoming, response, 503, "Gateway client key unavailable");
    let body: string | undefined;
    if (!listing) {
      const raw = await read(incoming, PAID_CODEX_BODY_LIMIT);
      if (raw === undefined) return refuse(incoming, response, 413, "Paid Codex request too large");
      body = checkedBody(raw, `${PAID_KEY_PREFIX}${name}/`);
      if (body === undefined) return refuse(incoming, response, 403, `Only ${PAID_KEY_PREFIX}${name}/ models run on this key`);
    }
    const connection = incoming.headers.connection?.toLowerCase().split(",").map(token => token.trim()) ?? [];
    const headers: OutgoingHttpHeaders = { authorization: `Bearer ${key}`, connection: "close" };
    for (const name of ["content-type", "accept", "openai-beta", "chatgpt-account-id", "originator", "session_id",
      "session-id", "thread-id", "user-agent", "x-openai-client-user-agent", "x-client-request-id", "x-codex-turn-metadata",
      "x-codex-turn-state", "x-codex-window-id", "x-codex-parent-thread-id", "x-codex-installation-id", "x-codex-routing-hint",
      "x-codex-exclude", "x-codex-beta-features", "x-openai-subagent", "x-openai-memgen-request", "version"]) {
      if (!connection.includes(name) && incoming.headers[name] !== undefined) headers[name] = incoming.headers[name];
    }
    if (body !== undefined) headers["content-length"] = Buffer.byteLength(body);
    const upstream = request({ hostname: "127.0.0.1", port: upstreamPort, method: incoming.method, path, headers, agent: false });
    response.once("close", () => { if (!response.writableFinished) upstream.destroy(); });
    const reply = await new Promise<IncomingMessage>((resolve, reject) => {
      upstream.once("response", resolve).on("error", reject);
      upstream.end(body);
    });
    if (!listing) {
      // Only a streamed answer is cut off: a list that breaks off fails its read and is answered with 502.
      reply.on("error", () => response.destroy());
      const kept = Object.fromEntries(Object.entries(reply.headers).filter(([header]) => !DROPPED.has(header) || header === "content-length"));
      response.writeHead(reply.statusCode ?? 502, { ...kept, connection: "close" });
      reply.pipe(response);
      return;
    }
    let models: string;
    try { models = await ownModels(reply, name); }
    catch (error: unknown) {
      return refuse(incoming, response, 502, `The balancer's model list is unreadable: ${(error as Error).message}`);
    }
    response.writeHead(200, { "content-type": "application/json", connection: "close" });
    response.end(models);
  }

  return server;
}
