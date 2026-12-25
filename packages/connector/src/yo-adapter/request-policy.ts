import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

import { normalizeModelListing, validateCompletionBody, type ValidatedCompletion } from "./request-body-policy.ts";

export interface Clock {
  after: (milliseconds: number, run: () => void) => () => void;
}

export interface ReviewUpstream {
  loginAlertFailure?: (() => string | undefined) | undefined;
  models: (signal: AbortSignal) => Promise<unknown>;
  complete: (request: ValidatedCompletion, response: ServerResponse, signal: AbortSignal) => Promise<void>;
}

export const EXCHANGE_TIMEOUT = new Error("yo-timeout");
export const GATEWAY_UNAVAILABLE = new Error("gateway-unavailable");
export const YO_LOGIN_REQUIRED = new Error("yo-login-required");

export interface RequestPolicyConfig {
  readonly tokenSha256: Buffer;
  readonly clock: Clock;
  readonly absoluteMilliseconds?: number;
}

export const REQUEST_LIMITS = {
  headerBytes: 16 * 1024, headerFields: 32, headerMilliseconds: 5_000, bodyMilliseconds: 30_000,
  bodyBytes: 4 * 1024 * 1024,
  // Five machines with five reviewers each, plus model lists. A burst that fills the line must still get its key checked.
  unauthenticated: 64, active: 32,
} as const;

const ALLOWED_HEADERS = new Set([
  "host", "authorization", "content-length", "content-type", "accept", "connection",
  "user-agent", "accept-encoding", "accept-language", "sec-fetch-mode",
]);
const CONNECTION_PROTECTED = new Set(["host", "authorization", "content-length", "content-type", "transfer-encoding"]);
const JSON_CONTENT_TYPE = /^application\/json(?:[ \t]*;[ \t]*charset=utf-8)?[ \t]*$/i;
const BEARER = /^bearer (\S+)$/i;
// The connector can carry the caller's loopback port in Host.
const LOOPBACK_AUTHORITY = /^127\.0\.0\.1(?::([1-9][0-9]{0,4}))?$/;
// The pinned critic won't replay a 503 when its Retry-After exceeds the seat's wait budget.
const GATEWAY_UNAVAILABLE_HEADERS = { "Retry-After": "1200" };

const REFUSALS = {
  refused: [400, "request-refused"],
  unauthorized: [401, "unauthorized"],
  timeout: [408, "request-timeout"],
  tooLarge: [413, "request-too-large"],
  upstream: [502, "yo-refused"],
  busy: [503, "overloaded"],
  modelsUnavailable: [503, "models-unavailable"],
  gatewayUnavailable: [503, "gateway-unavailable"],
  yoLoginRequired: [503, "yo-login-required"],
} as const;
type Refusal = keyof typeof REFUSALS;

/** What arrived on one connection, so bytes beyond the first request are seen however the parser treats them. */
interface SocketState {
  holdsUnauthenticatedSlot: boolean;
  cancelHeaderDeadline: () => void;
  received: number;
  head: Buffer;
  headEnd: number | undefined;
  tail: Buffer;
  /** Set when the exchange reaches yo; any subsequent bytes past the request destroy the socket. */
  dispatchedBodyLength: number | undefined;
}

const TAIL_WINDOW = 64;

function recordBytes(state: SocketState, chunk: Buffer): void {
  state.received += chunk.length;
  state.tail = Buffer.concat([state.tail, chunk.subarray(-TAIL_WINDOW)]).subarray(-TAIL_WINDOW);
  if (state.headEnd === undefined) {
    state.head = Buffer.concat([state.head, chunk.subarray(0, REQUEST_LIMITS.headerBytes + 4)]).subarray(0, REQUEST_LIMITS.headerBytes + 4);
    const end = state.head.indexOf("\r\n\r\n");
    state.headEnd = end < 0 ? undefined : end + 4;
  }
}

/** Anything after the declared request counts, except one lone CRLF (possibly split across reads), which the parser also skips between messages. */
function hasBytesBeyondRequest(state: SocketState, bodyLength: number): boolean {
  if (state.headEnd === undefined) {
    return true;
  }
  const extra = state.received - (state.headEnd + bodyLength);
  const lastBytes = state.tail.subarray(-extra).toString("latin1");
  return extra > 0 && !(extra <= 2 && "\r\n".startsWith(lastBytes));
}

function refusalBody(kind: Refusal, operatorAlert?: { sent: boolean; reason: string }): string {
  const message = kind === "busy" ? "Cairn's yo adapter was full" : undefined;
  return JSON.stringify({ error: REFUSALS[kind][1], message, operatorAlert });
}

function refusalHead(kind: Refusal): { head: string; body: string } {
  const [status] = REFUSALS[kind];
  const body = refusalBody(kind);
  const head = `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`;
  return { head, body };
}

function refuseSocket(socket: Duplex, kind: Refusal): void {
  const { head, body } = refusalHead(kind);
  socket.end(head + body, () => socket.destroy());
}

function send(res: ServerResponse, status: number, contentType: string, body: string, headers?: Record<string, string>): void {
  res.writeHead(status, { Connection: "close", "Content-Type": contentType, "Content-Length": Buffer.byteLength(body), ...headers });
  res.end(body);
}

function refuse(res: ServerResponse, kind: Refusal, alertFailure?: string): void {
  const operatorAlert = alertFailure === undefined ? undefined : { sent: false, reason: alertFailure };
  send(res, REFUSALS[kind][0], "application/json", refusalBody(kind, operatorAlert),
    kind === "gatewayUnavailable" || kind === "yoLoginRequired" ? GATEWAY_UNAVAILABLE_HEADERS : undefined);
}

function readHeaders(req: IncomingMessage): Map<string, string> | undefined {
  if (req.rawHeaders.length > 2 * REQUEST_LIMITS.headerFields) return undefined;
  const headers = new Map<string, string>();
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const name = (req.rawHeaders[index] ?? "").toLowerCase();
    if (!ALLOWED_HEADERS.has(name) || headers.has(name)) {
      return undefined;
    }
    headers.set(name, req.rawHeaders[index + 1] ?? "");
  }
  return headers;
}

function nominatesProtectedField(connection: string | undefined): boolean {
  const tokens = (connection ?? "").split(",").map((token) => token.trim().toLowerCase());
  return tokens.some((token) => CONNECTION_PROTECTED.has(token));
}

function bearerMatches(authorization: string | undefined, tokenSha256: Buffer): boolean {
  const token = BEARER.exec(authorization ?? "")?.[1];
  return token !== undefined && timingSafeEqual(createHash("sha256").update(token).digest(), tokenSha256);
}

/**
 * The strict HTTP front of the review endpoint. A request reaches `upstream` only after framing, headers,
 * bearer, size and body checks pass, and each connection carries one exchange.
 */
export function createRequestPolicyServer(config: RequestPolicyConfig, upstream: ReviewUpstream): Server {
  if (config.tokenSha256.length !== 32) {
    throw new Error("tokenSha256 must be 32 bytes");
  }
  const server = createServer({ insecureHTTPParser: false, maxHeaderSize: REQUEST_LIMITS.headerBytes, requestTimeout: 0, headersTimeout: 0 });
  server.maxRequestsPerSocket = 1;
  // The connector can send FIN and still be waiting for a reply.
  Object.assign(server, { httpAllowHalfOpen: true });
  const states = new WeakMap<Duplex, SocketState>();
  let unauthenticated = 0;
  let active = 0;
  // Oldest first. A waiting request's body stays unread.
  const line = new Set<() => void>();

  /** Runs `admit` when a place is free, unless the caller leaves or the wait outlasts a whole exchange. */
  function waitForPlace(res: ServerResponse, admit: () => void): void {
    const leave = (): void => {
      line.delete(take);
      cancelWait?.();
      res.off("close", leave);
    };
    const take = (): void => {
      leave();
      admit();
    };
    const cancelWait = config.absoluteMilliseconds === undefined ? undefined : config.clock.after(config.absoluteMilliseconds, () => {
      leave();
      refuse(res, "busy");
    });
    line.add(take);
    res.once("close", leave);
  }

  function releaseUnauthenticatedSlot(state: SocketState): void {
    if (state.holdsUnauthenticatedSlot) {
      state.holdsUnauthenticatedSlot = false;
      unauthenticated -= 1;
    }
  }

  server.on("connection", (socket) => {
    if (unauthenticated >= REQUEST_LIMITS.unauthenticated) {
      refuseSocket(socket, "busy");
      return;
    }
    unauthenticated += 1;
    const cancelHeaderDeadline = config.clock.after(REQUEST_LIMITS.headerMilliseconds, () => refuseSocket(socket, "timeout"));
    const state: SocketState = {
      holdsUnauthenticatedSlot: true, cancelHeaderDeadline, received: 0, head: Buffer.alloc(0), headEnd: undefined, tail: Buffer.alloc(0),
      dispatchedBodyLength: undefined,
    };
    states.set(socket, state);
    socket.on("data", (chunk: Buffer) => {
      recordBytes(state, chunk);
      if (state.dispatchedBodyLength !== undefined && hasBytesBeyondRequest(state, state.dispatchedBodyLength)) {
        socket.destroy();
      }
    });
    socket.once("close", () => {
      cancelHeaderDeadline();
      releaseUnauthenticatedSlot(state);
    });
  });
  // After dispatch, refusal drops the connection instead of sending a response.
  const refuseOrDrop = (socket: Duplex): void => {
    if (states.get(socket)?.dispatchedBodyLength === undefined) {
      refuseSocket(socket, "refused");
    } else {
      socket.destroy();
    }
  };
  server.on("clientError", (_error, socket) => refuseOrDrop(socket));
  for (const event of ["upgrade", "connect"] as const) {
    server.on(event, (_request: IncomingMessage, socket: Duplex) => refuseOrDrop(socket));
  }
  for (const event of ["checkContinue", "checkExpectation"] as const) {
    server.on(event, (_request: IncomingMessage, res: ServerResponse) => refuse(res, "refused"));
  }

  async function readBody(req: IncomingMessage, res: ServerResponse): Promise<Buffer | undefined> {
    const cancelDeadline = config.clock.after(REQUEST_LIMITS.bodyMilliseconds, () => {
      refuse(res, "timeout");
      req.destroy();
    });
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk as Buffer);
      }
      return Buffer.concat(chunks);
    } catch {
      return undefined;
    } finally {
      cancelDeadline();
    }
  }

  /** Lets Node finish parsing this read so bytes after the request are counted before dispatch; later bytes are checked as they arrive. */
  async function isSoleExchange(socket: Duplex, bodyLength: number): Promise<boolean> {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const state = states.get(socket);
    if (socket.destroyed || state === undefined || hasBytesBeyondRequest(state, bodyLength)) {
      return false;
    }
    state.dispatchedBodyLength = bodyLength;
    return true;
  }

  async function answerModels(req: IncomingMessage, res: ServerResponse, signal: AbortSignal): Promise<void> {
    if (!(await isSoleExchange(req.socket, 0))) {
      return refuse(res, "refused");
    }
    const listing = await upstream.models(signal).then(normalizeModelListing, (error: unknown) => {
      if (error === GATEWAY_UNAVAILABLE || error === YO_LOGIN_REQUIRED) throw error;
      return undefined;
    });
    if (res.destroyed) return;
    if (listing === undefined) {
      refuse(res, "modelsUnavailable");
    } else {
      send(res, 200, "application/json", JSON.stringify(listing));
    }
  }

  async function answerCompletion(req: IncomingMessage, res: ServerResponse, length: string | undefined, signal: AbortSignal): Promise<void> {
    if (length === undefined || !JSON_CONTENT_TYPE.test(req.headers["content-type"] ?? "")) {
      return refuse(res, "refused");
    }
    if (Number(length) > REQUEST_LIMITS.bodyBytes) {
      return refuse(res, "tooLarge");
    }
    const bytes = await readBody(req, res);
    if (bytes === undefined) {
      return;
    }
    let validated: ValidatedCompletion | undefined;
    try {
      validated = validateCompletionBody(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)));
    } catch {
      validated = undefined;
    }
    if (validated === undefined) {
      return refuse(res, "refused");
    }
    if (!(await isSoleExchange(req.socket, bytes.length))) {
      return refuse(res, "refused");
    }
    await upstream.complete(validated, res, signal);
  }

  server.on("request", (req, res) => {
    const state = states.get(req.socket);
    if (state === undefined) return;
    state.cancelHeaderDeadline();
    const headers = readHeaders(req);
    const route = `${req.method} ${req.url}`;
    const isModels = route === "GET /v1/models";
    if (req.httpVersion !== "1.1" || headers === undefined || (!isModels && route !== "POST /v1/chat/completions")) {
      return refuse(res, "refused");
    }
    const authority = LOOPBACK_AUTHORITY.exec(headers.get("host") ?? "");
    if (authority === null || Number(authority[1] ?? 0) > 65_535 || nominatesProtectedField(headers.get("connection"))) {
      return refuse(res, "refused");
    }
    if (!bearerMatches(headers.get("authorization"), config.tokenSha256)) {
      return refuse(res, "unauthorized");
    }
    releaseUnauthenticatedSlot(state);
    const admit = (): void => runExchange(req, res, headers.get("content-length"), isModels);
    if (active < REQUEST_LIMITS.active) admit();
    else waitForPlace(res, admit);
  });

  function runExchange(req: IncomingMessage, res: ServerResponse, length: string | undefined, isModels: boolean): void {
    active += 1;
    const controller = new AbortController();
    const disconnect = () => { if (!res.writableFinished) controller.abort(); };
    res.once("close", disconnect);
    const closed = new Promise<void>((resolve) => res.once("close", resolve));
    const cancelAbsolute = config.absoluteMilliseconds === undefined ? undefined :
      config.clock.after(config.absoluteMilliseconds, () => {
        controller.abort(EXCHANGE_TIMEOUT);
        if (res.headersSent) res.destroy();
      });
    let exchange = Promise.resolve();
    if (!isModels) {
      exchange = answerCompletion(req, res, length, controller.signal);
    } else if (length === undefined) {
      exchange = answerModels(req, res, controller.signal);
    } else {
      refuse(res, "refused");
    }
    void exchange.catch((error: unknown) => {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else if (error === YO_LOGIN_REQUIRED) refuse(res, "yoLoginRequired", isModels ? upstream.loginAlertFailure?.() : undefined);
      else refuse(res, error === GATEWAY_UNAVAILABLE ? "gatewayUnavailable" : "upstream");
    }).finally(async () => {
      // A slow consumer can still hold buffered response bytes after yo closes.
      await closed;
      cancelAbsolute?.();
      res.off("close", disconnect);
      active -= 1;
      const [next] = line;
      next?.();
    });
  }

  return server;
}
