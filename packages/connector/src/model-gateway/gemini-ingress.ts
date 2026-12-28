import { createServer, request, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { finished, Readable, Transform, type Duplex } from "node:stream";
import { GEMINI_GATEWAY_MODELS } from "@cairn/contract/fleet";
import { transportDebugEnabled } from "@cairn/host-service";
import { GEMINI_CATALOG_PATH } from "./acceptance.ts";
import { checkedBody, PAID_CODEX_BODY_LIMIT, read } from "./paid-codex-port.ts";

const MODELS = new Set<string>(GEMINI_GATEWAY_MODELS);
const METHODS = {
  catalog: "GET",
  model: "GET",
  generateContent: "POST",
  streamGenerateContent: "POST",
  countTokens: "POST",
} as const;
const MODEL_PATH = /^\/v1beta\/models\/([a-z0-9.-]{1,64})(?::(generateContent|streamGenerateContent|countTokens))?$/u;

const MUSE_METHODS = new Map([["/muse-code/models", "GET"], ["/v1/responses", "POST"], ["/muse-code/search", "POST"]]);
const MUSE_TARGET = /^\/(?:muse-code\/|v1\/responses)/u;

/** Exactly the calls Muse makes. The gateway's end asks this too. */
export function musePathAllowed(method: string | undefined, path: string): boolean {
  return method !== undefined && MUSE_METHODS.get(path) === method;
}

// Inline media is part of the Gemini JSON API. Cap the decoded HTTP body at 16 MiB.
export const GEMINI_BODY_LIMIT = 16 * 1024 * 1024;

/** Exactly the native calls Cairn's agents make, compared before anything normalizes the path. The gateway's end of a relay stream asks this too. */
export function geminiPathAllowed(method: string | undefined, path: string): boolean {
  if (path === GEMINI_CATALOG_PATH) return method === METHODS.catalog;
  const model = MODEL_PATH.exec(path);
  return model !== null && MODELS.has(model[1] ?? "") && method === METHODS[(model[2] ?? "model") as keyof typeof METHODS];
}

// A Muse model call carries the whole conversation, images included, as a paid Codex one does.
const bodyLimit = ({ url = "" }: IncomingMessage): number => url.split("?", 1)[0] === "/v1/responses" ? PAID_CODEX_BODY_LIMIT : GEMINI_BODY_LIMIT;

function targetOf({ method, url }: IncomingMessage): string | undefined {
  if (url === undefined || /[\r\n#\\]/u.test(url)) return;
  const queryAt = url.indexOf("?");
  const path = queryAt < 0 ? url : url.slice(0, queryAt);
  if (musePathAllowed(method, path)) return path;
  if (!geminiPathAllowed(method, path)) return;
  const alt = new URLSearchParams(queryAt < 0 ? "" : url.slice(queryAt + 1)).getAll("alt");
  return alt.length === 1 && alt[0] === "sse" ? path + "?alt=sse" : path;
}

// Node closes the socket as soon as a reply ends, and unread upload bytes then reset the lane before it reads
// it. So the close waits for the body. `body.read` counts body bytes only: headers and framing are not upload.
function closeAfterUpload(incoming: IncomingMessage, body: Readonly<{ read: number }>): void {
  const limit = bodyLimit(incoming);
  if (Number(incoming.headers["content-length"] ?? 0) > limit) return;
  const { socket } = incoming;
  const close = socket.destroySoon.bind(socket);
  // Node calls this once the reply is written; until then nothing here acts on the socket.
  socket.destroySoon = () => {
    if (body.read > limit) return close();
    finished(incoming, close);
    incoming.on("data", function stopAtLimit() {
      if (body.read > limit) { incoming.off("data", stopAtLimit); close(); }
    });
  };
}

/** A lane still waiting for 100 Continue will send no body, so there is none to wait for. */
function refuse(incoming: IncomingMessage, response: ServerResponse, status: number, detail: string, awaitsContinue: boolean, body: Readonly<{ read: number }>): void {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) return void response.destroy();
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" });
  if (!awaitsContinue) closeAfterUpload(incoming, body);
  response.end(detail);
  incoming.resume();
}

export function createGeminiIngressServer(upstreamPort: number, readKey: () => string | undefined) {
  const server = createServer({ maxHeaderSize: 16 * 1024 }, (incoming, response) => forward(incoming, response, false));
  server.maxHeadersCount = 0;
  server.maxRequestsPerSocket = 1;
  server.on("checkContinue", (incoming, response) => forward(incoming, response, true));
  server.on("connect", (_incoming, socket) => refuseDetached(socket, "405 Method Not Allowed"));
  server.on("upgrade", (_incoming, socket) => refuseDetached(socket, "400 Bad Request"));

  function forward(incoming: IncomingMessage, response: ServerResponse, expectContinue: boolean): void {
    incoming.on("error", () => undefined);
    // Paused, so no byte flows until a pipe or resume() takes the upload.
    const body = { read: 0 };
    incoming.on("data", (chunk: Buffer) => { body.read += chunk.length; }).pause();
    const asker = MUSE_TARGET.test(incoming.url ?? "") ? "Muse" : "Gemini";
    const path = targetOf(incoming);
    // A web page can send here without asking first; Muse never sends an origin.
    if (path === undefined || (asker === "Muse" && incoming.headers.origin !== undefined)) {
      return refuse(incoming, response, 403, `${asker} request refused`, expectContinue, body);
    }
    const connection = incoming.headers.connection?.toLowerCase().split(",").map(token => token.trim()) ?? [];
    const length = incoming.headers["content-length"];
    const encoding = incoming.headers["transfer-encoding"];
    if (incoming.headers.upgrade !== undefined || connection.includes("upgrade")
      || connection.includes("content-length") || connection.includes("transfer-encoding")
      || (length !== undefined && encoding !== undefined)
      || (encoding !== undefined && encoding.toLowerCase() !== "chunked")
      || (incoming.method === "GET" && (encoding !== undefined || Number(length ?? 0) !== 0))) {
      return refuse(incoming, response, 400, `Invalid ${asker} request framing`, expectContinue, body);
    }
    if (length !== undefined && Number(length) > bodyLimit(incoming)) {
      return refuse(incoming, response, 413, `${asker} request too large`, expectContinue, body);
    }
    if (transportDebugEnabled()) return refuse(incoming, response, 503, `Disable NODE_DEBUG for ${asker}`, expectContinue, body);

    let key: string | undefined;
    try { key = readKey(); } catch { /* A failed read and a missing key have the same outcome here. */ }
    if (key === undefined || !/^[!-~]{1,1024}$/u.test(key)) {
      return refuse(incoming, response, 503, `${asker} client key unavailable`, expectContinue, body);
    }
    const headers: OutgoingHttpHeaders = { "x-goog-api-key": key, connection: "close" };
    for (const name of ["content-type", "accept"]) {
      if (!connection.includes(name) && incoming.headers[name] !== undefined) headers[name] = incoming.headers[name];
    }
    if (length !== undefined) headers["content-length"] = length;
    if (encoding !== undefined) headers["transfer-encoding"] = "chunked";
    if (path !== "/v1/responses") return send(incoming, response, path, key, headers, body, expectContinue);
    if (expectContinue) response.writeContinue();
    // Read whole, so the model is checked before anything is sent on.
    read(incoming, bodyLimit(incoming)).then((raw) => {
      if (response.destroyed) return;
      if (raw === undefined) return refuse(incoming, response, 413, `${asker} request too large`, false, body);
      const checked = checkedBody(raw, "muse-");
      if (checked === undefined) return refuse(incoming, response, 403, "Only muse- models run for Muse", false, body);
      // Invalid UTF-8 grows when written anew, so the limit holds for what is sent too.
      if (Buffer.byteLength(checked) > bodyLimit(incoming)) return refuse(incoming, response, 413, `${asker} request too large`, false, body);
      delete headers["transfer-encoding"];
      headers["content-length"] = Buffer.byteLength(checked);
      send(Readable.from([Buffer.from(checked)]), response, path, key, headers, body, false, incoming);
    }).catch((error: unknown) => {
      // Only the code: a message can quote the request. A cut alone would read as a gateway that is down.
      refuse(incoming, response, 502, `${asker} request failed (${(error as NodeJS.ErrnoException).code ?? "unreadable"})`, false, body);
    });
  }

  function send(source: Readable, response: ServerResponse, path: string, key: string, headers: OutgoingHttpHeaders,
    body: Readonly<{ read: number }>, expectContinue: boolean, incoming = source as IncomingMessage): void {
    const asker = MUSE_TARGET.test(path) ? "Muse" : "Gemini";
    const encoding = headers["transfer-encoding"];
    const length = headers["content-length"];
    const hasBody = encoding !== undefined || Number(length ?? 0) > 0;
    if (hasBody) headers.expect = "100-continue";
    const credential = Buffer.from(key);
    const upstream = request({ hostname: "127.0.0.1", port: upstreamPort, method: incoming.method, path, headers, agent: false });
    const cancel = (): void => { upstream.destroy(); };
    response.once("close", () => {
      if (!response.writableFinished) cancel();
    });
    let receivedReply = false;
    let uploadStarted = false;
    let uploadDraining = false;
    let exceeded = false;
    const limited = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        if (exceeded) return done();
        if (body.read > bodyLimit(incoming)) {
          exceeded = true;
          refuse(incoming, response, 413, `${asker} request too large`, false, body);
          cancel();
          return done();
        }
        done(null, receivedReply ? undefined : chunk);
      },
    });
    const awaitsContinue = (): boolean => expectContinue && !uploadStarted;
    const drainUpload = (): void => {
      if (uploadDraining) return;
      uploadDraining = true;
      limited.unpipe(upstream);
      limited.resume();
      if (!uploadStarted) source.pipe(limited);
    };
    const badGateway = (): void => {
      drainUpload();
      refuse(incoming, response, 502, `${asker} upstream unavailable`, awaitsContinue(), body);
    };
    upstream.on("error", () => {
      if (receivedReply) return;
      drainUpload();
      // Let a reply already being delivered take precedence over the upload error.
      setImmediate(() => {
        if (!receivedReply) badGateway();
      });
    });
    upstream.once("upgrade", (_reply, socket) => {
      socket.destroy();
      badGateway();
    });
    upstream.once("response", (reply) => {
      receivedReply = true;
      reply.on("error", badGateway);
      drainUpload();
      if (exceeded || response.destroyed || response.writableEnded) return;
      const responseHeaders: OutgoingHttpHeaders = { connection: "close" };
      for (const name of ["content-type", "content-length", "retry-after"]) {
        const value = reply.headers[name];
        if (typeof value === "string" && !value.includes(key)) responseHeaders[name] = value;
      }
      if (reply.headers["content-encoding"] !== undefined && reply.headers["content-encoding"] !== "identity") {
        cancel();
        return badGateway();
      }
      response.writeHead(reply.statusCode ?? 502, responseHeaders);
      const checked = withoutCredential(credential);
      checked.once("error", () => {
        cancel();
        response.destroy();
      });
      if (!awaitsContinue()) closeAfterUpload(incoming, body);
      reply.pipe(checked).pipe(response);
    });
    const sendBody = (): void => {
      if (receivedReply || uploadDraining || limited.destroyed || upstream.destroyed || upstream.writableEnded
        || response.headersSent || response.destroyed || response.writableEnded) return;
      uploadStarted = true;
      if (expectContinue) response.writeContinue();
      source.pipe(limited).pipe(upstream);
    };
    if (hasBody) {
      // The relay can reset when the balancer closes with upload bytes still in flight.
      upstream.once("continue", sendBody);
      upstream.flushHeaders();
    } else sendBody();
  }

  return server;
}

function refuseDetached(socket: Duplex, status: string): void {
  socket.on("error", () => undefined);
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

function withoutCredential(credential: Buffer): Transform {
  let pending = Buffer.alloc(0);
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const bytes = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      if (bytes.includes(credential)) return done(new Error("Unexpected Gemini response"));
      // Delay only a possible credential prefix, so complete SSE events can flush immediately.
      let overlap = Math.min(bytes.length, credential.length - 1);
      while (overlap > 0 && !bytes.subarray(-overlap).equals(credential.subarray(0, overlap))) overlap -= 1;
      pending = Buffer.from(bytes.subarray(bytes.length - overlap));
      done(null, bytes.subarray(0, bytes.length - overlap));
    },
    flush(done) { done(null, pending); },
  });
}
