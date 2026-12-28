import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { finished, type Duplex } from "node:stream";
import { transportDebugEnabled } from "@cairn/host-service";
import { geminiPathAllowed, musePathAllowed } from "./gemini-ingress.ts";
import { paidCodexMethod } from "./paid-codex-port.ts";

/** Only this server's own refusals carry it. The balancer refuses management too, so its 403 proves no filter. */
export const RELAY_REFUSAL_HEADER = "x-cairn-relay-refused";
const MAX_HEADER_BYTES = 64 * 1024;
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "upgrade", "expect"]);

/** Members also reach paid Codex keys and added endpoints on this balancer. */
function allowed({ method, url = "" }: IncomingMessage): boolean {
  if (/[#\\]/u.test(url)) return false;
  const [path = ""] = url.split("?", 1);
  return method === (path === "/v1/chat/completions" ? "POST" : paidCodexMethod(path)) || geminiPathAllowed(method, path) || musePathAllowed(method, path);
}

/** One request, read the same way by everything on its path. */
function plainFraming({ headers, method }: IncomingMessage): boolean {
  const { "content-length": length, "transfer-encoding": encoding, connection = "" } = headers;
  return headers.upgrade === undefined && !/\b(?:upgrade|content-length|transfer-encoding)\b/iu.test(connection)
    && (length === undefined || encoding === undefined) && (encoding === undefined || encoding.toLowerCase() === "chunked")
    && (method !== "GET" || (encoding === undefined && Number(length ?? 0) === 0));
}

/** Every header but those of the one connection, in order and with repeats. */
function endToEnd({ rawHeaders, headers }: IncomingMessage, dropped: readonly string[] = []): string[] {
  const named = new Set([...dropped, ...(headers.connection ?? "").toLowerCase().split(",").map(name => name.trim())]);
  const kept: string[] = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const [name = "", value = ""] = rawHeaders.slice(index, index + 2);
    if (!HOP_BY_HOP.has(name.toLowerCase()) && !named.has(name.toLowerCase())) kept.push(name, value);
  }
  return [...kept, "Connection", "close"];
}

/** Unread upload bytes would reset the stream before the caller has read an early reply, so the close waits for them. */
function readUploadBeforeClose(incoming: IncomingMessage): void {
  const { socket } = incoming;
  const close = socket.destroySoon.bind(socket);
  socket.destroySoon = () => { finished(incoming, close); };
  incoming.resume();
}

function refuse(incoming: IncomingMessage, response: ServerResponse, status: number, detail: string, awaitsContinue: boolean): void {
  if (response.destroyed) return;
  if (response.headersSent) return void response.destroy();
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close", [RELAY_REFUSAL_HEADER]: "1" });
  if (!awaitsContinue) readUploadBeforeClose(incoming);
  response.end(detail);
}

/**
 * The gateway's end of a Gemini relay stream: one request, sent on unchanged when its method and path are model traffic.
 * It trusts no member's filter. It keeps no body and caps none; the balancer judges the member's own key.
 */
export function createGeminiRelayServer(upstreamPort: number) {
  const server = createServer({ maxHeaderSize: MAX_HEADER_BYTES, requestTimeout: 0 }, (incoming, response) => forward(incoming, response, false));
  server.maxHeadersCount = 0;
  server.maxRequestsPerSocket = 1;
  server.on("checkContinue", (incoming, response) => forward(incoming, response, true));
  server.on("connect", (_incoming, socket) => refuseDetached(socket, "405 Method Not Allowed"));
  server.on("upgrade", (_incoming, socket) => refuseDetached(socket, "400 Bad Request"));

  function forward(incoming: IncomingMessage, response: ServerResponse, expectsContinue: boolean): void {
    incoming.on("error", () => { response.destroy(); });
    if (!allowed(incoming)) return refuse(incoming, response, 403, "Gemini request refused", expectsContinue);
    if (!plainFraming(incoming)) return refuse(incoming, response, 400, "Invalid Gemini request framing", expectsContinue);
    if (transportDebugEnabled()) return refuse(incoming, response, 503, "Disable NODE_DEBUG for Gemini", expectsContinue);
    const hasBody = incoming.headers["transfer-encoding"] !== undefined || Number(incoming.headers["content-length"] ?? 0) > 0;
    // The balancer is always asked first, so its early refusal is read before an upload can break the connection.
    const headers = [...endToEnd(incoming), ...(hasBody ? ["Expect", "100-continue"] : [])];
    const upstream = request({ hostname: "127.0.0.1", port: upstreamPort, method: incoming.method, path: incoming.url, headers, agent: false, maxHeaderSize: MAX_HEADER_BYTES });
    let replied = false;
    let uploading = false;
    response.once("close", () => { if (!response.writableFinished) upstream.destroy(); });
    upstream.on("error", () => {
      // A reply already on its way counts for more than the upload's error.
      setImmediate(() => { if (!replied) refuse(incoming, response, 502, "Gemini upstream unavailable", expectsContinue && !uploading); });
    });
    upstream.once("continue", () => {
      if (replied || response.destroyed) return;
      uploading = true;
      if (expectsContinue) response.writeContinue();
      incoming.pipe(upstream);
    });
    upstream.once("response", (reply) => {
      replied = true;
      if (response.destroyed) return;
      incoming.unpipe(upstream);
      reply.on("error", () => { response.destroy(); });
      response.writeHead(reply.statusCode ?? 502, reply.statusMessage, endToEnd(reply, ["transfer-encoding"]));
      if (uploading || !expectsContinue) readUploadBeforeClose(incoming);
      reply.pipe(response);
    });
    if (hasBody) upstream.flushHeaders();
    else upstream.end();
  }

  return server;
}

function refuseDetached(socket: Duplex, status: string): void {
  socket.on("error", () => undefined);
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}
