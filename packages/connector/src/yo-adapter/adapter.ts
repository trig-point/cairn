import { once } from "node:events";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

import { createRequestPolicyServer, EXCHANGE_TIMEOUT, GATEWAY_UNAVAILABLE, YO_LOGIN_REQUIRED, type Clock } from "./request-policy.ts";
import { createSseJudge, judgeBuffered, judgeHead, responseAbort, responseFailure, SSE_HEADERS, RESPONSE_LIMITS, type FailureCode } from "./response-policy.ts";
import { createYoCredential, YO_COMMAND } from "./yo-credential.ts";

import type { createLoginAlert } from "./login-alert.ts";
import { normalizeModelListing } from "./request-body-policy.ts";
import { HOST_PORTS } from "./ports.ts";

export const LOOPBACK = "127.0.0.1";
export const YO_PORT: number = HOST_PORTS.yo;
export const RESPONSE_DEADLINES = { headerMilliseconds: 1_200_000, idleMilliseconds: 1_200_000, absoluteMilliseconds: 1_200_000 } as const;
export const STOP_MILLISECONDS = 5_000;
export const STOP_TIMEOUT = new Error("adapter-stop-timeout");
export const ABORT_FLUSH_MILLISECONDS = 500;

export interface AdapterClock extends Clock {
  now: () => number;
}

const realClock: AdapterClock = {
  now: () => performance.now(),
  after(milliseconds, run) {
    const handle = setTimeout(run, milliseconds);
    return () => clearTimeout(handle);
  },
};

function trackSocket(sockets: Set<Socket>, socket: Socket) {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
}

function sendFailure(response: ServerResponse, code: FailureCode, clock: Clock) {
  if (response.destroyed) return;
  if (!response.headersSent) {
    const failure = responseFailure(code);
    response.writeHead(failure.status, { Connection: "close", ...failure.headers }).end(failure.body);
    return;
  }
  // A terminating chunk would let the client mistake a failed stream for a complete one.
  const cancel = clock.after(ABORT_FLUSH_MILLISECONDS, () => response.destroy());
  response.once("close", cancel);
  if (!response.write(responseAbort(code).event, () => response.destroy())) response.destroy();
}

async function readBuffered(source: IncomingMessage, limit: number = RESPONSE_LIMITS.totalBytes) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of source as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error("response limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

async function requiresYoLogin(source: IncomingMessage, clock: Clock) {
  if (source.headers["x-yo-llm-error"] === "login_required") return true;
  if (!/^application\/json(?:\s*;|$)/iu.test(source.headers["content-type"] ?? "")) return false;
  const cancel = clock.after(1_000, () => source.destroy());
  try {
    const body = JSON.parse((await readBuffered(source, 4_096)).toString("utf8"));
    return body?.error?.code === "login_required" || body?.code === "login_required";
  } catch {
    return false;
  } finally {
    cancel();
  }
}

async function streamCompletion(source: IncomingMessage, response: ServerResponse, clock: AdapterClock, signal: AbortSignal) {
  const judge = createSseJudge({ now: clock.now, ...RESPONSE_DEADLINES });
  for await (const chunk of source as AsyncIterable<Buffer>) {
    signal.throwIfAborted();
    const { frames, outcome } = judge.push(chunk);
    if (frames) {
      if (!response.headersSent) response.writeHead(200, { Connection: "close", ...SSE_HEADERS });
      if (!response.write(frames)) await once(response, "drain", { signal });
    }
    if (outcome === "complete") {
      response.end();
      return true;
    }
    if (outcome !== "continue") {
      sendFailure(response, outcome.code, clock);
      return false;
    }
  }
  const { outcome } = judge.end();
  if (typeof outcome === "object") sendFailure(response, outcome.code, clock);
  return false;
}

export function createReviewAdapter(
  config: { listenPort: number; tokenSha256: Buffer },
  { clock = realClock, upstreamPort = YO_PORT, command = YO_COMMAND, loginAlert }: {
    clock?: AdapterClock; upstreamPort?: number; command?: typeof YO_COMMAND;
    loginAlert?: ReturnType<typeof createLoginAlert>;
  } = {},
) {
  const credentials = createYoCredential(clock, command);
  const downstreamSockets = new Set<Socket>();
  const upstreamSockets = new Set<Socket>();
  const calls = new Set<Promise<unknown>>();
  let stopping: Promise<void> | undefined;

  async function exchange(
    signal: AbortSignal,
    completion?: { payload: string; stream: boolean; response: ServerResponse },
  ): Promise<unknown> {
    signal.throwIfAborted();
    const credential = credentials.get();
    const timer = new AbortController();
    const lifetime = AbortSignal.any([signal, timer.signal]);
    const timeout = () => timer.abort(EXCHANGE_TIMEOUT);
    let cancel = clock.after(RESPONSE_DEADLINES.headerMilliseconds, timeout);
    const accept = completion?.stream ? "text/event-stream" : "application/json";
    const outgoing = request({
      host: LOOPBACK, port: upstreamPort, path: completion ? "/v1/chat/completions" : "/v1/models",
      method: completion ? "POST" : "GET", agent: false, insecureHTTPParser: false,
      maxHeaderSize: RESPONSE_LIMITS.headerBytes, signal: lifetime,
      headers: {
        Authorization: `Bearer ${credential.secret}`, Accept: accept, "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(completion?.payload ?? ""), Connection: "close",
      },
    });
    outgoing.on("error", () => undefined);
    outgoing.once("socket", (socket) => trackSocket(upstreamSockets, socket));
    const requestClosed = new AbortController();
    const closed = new Promise<void>((resolve) => outgoing.once("close", () => {
      requestClosed.abort();
      resolve();
    }));
    let source: IncomingMessage | undefined;
    try {
      // An unsupported upgrade can close the request without a response or an error.
      const response = once(outgoing, "response", { signal: AbortSignal.any([lifetime, requestClosed.signal]) });
      outgoing.end(completion?.payload);
      [source] = await response as [IncomingMessage];
      source.on("error", () => undefined);
      cancel();
      if (source.statusCode === 401) {
        throw await credentials.reject(credential, requiresYoLogin(source, clock), loginAlert?.expired);
      }
      const head = { status: source.statusCode ?? 0, rawHeaders: source.rawHeaders };
      const refused = judgeHead(head, completion?.stream ? "sse" : "json");
      if (refused) {
        if (completion) sendFailure(completion.response, refused.code, clock);
        return undefined;
      }
      cancel = clock.after(RESPONSE_DEADLINES.idleMilliseconds, timeout);
      // Observe network bytes without turning the incoming stream into a flowing stream.
      source.on("readable", function resetIdle() {
        cancel();
        cancel = clock.after(RESPONSE_DEADLINES.idleMilliseconds, timeout);
      });
      if (completion?.stream) {
        if (await streamCompletion(source, completion.response, clock, lifetime) && credentials.accept(credential)) void loginAlert?.recovered();
        return undefined;
      }
      const body = await readBuffered(source);
      lifetime.throwIfAborted();
      if (!completion) {
        const listing = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body));
        if (normalizeModelListing(listing) !== undefined && credentials.accept(credential)) void loginAlert?.recovered();
        return listing;
      }
      const answer = judgeBuffered(head, body);
      if (answer.status === 200 && credentials.accept(credential)) void loginAlert?.recovered();
      completion.response.writeHead(answer.status, { Connection: "close", ...answer.headers }).end(answer.body);
    } catch (error) {
      if (error === GATEWAY_UNAVAILABLE || error === YO_LOGIN_REQUIRED) throw error;
      if (completion) {
        const code = lifetime.reason === EXCHANGE_TIMEOUT ? "yo-timeout" : source ? "yo-response-invalid" : "yo-refused";
        sendFailure(completion.response, code, clock);
      }
    } finally {
      cancel();
      outgoing.destroy();
      await closed;
    }
    return undefined;
  }

  function trackedExchange(signal: AbortSignal, completion?: Parameters<typeof exchange>[1]) {
    const call = exchange(signal, completion);
    calls.add(call);
    return call.finally(() => calls.delete(call));
  }

  const server = createRequestPolicyServer({
    tokenSha256: config.tokenSha256, clock, absoluteMilliseconds: RESPONSE_DEADLINES.absoluteMilliseconds,
  }, {
    loginAlertFailure: loginAlert?.failure,
    models: (signal) => trackedExchange(signal),
    async complete(request, response, signal) {
      await trackedExchange(signal, { ...request, response });
    },
  });
  server.on("connection", (socket) => trackSocket(downstreamSockets, socket));

  return {
    server,
    async start() {
      await credentials.warm();
      if (stopping) return;
      const listening = once(server, "listening");
      server.listen(config.listenPort, LOOPBACK);
      await listening;
    },
    stop() {
      if (stopping) return stopping;
      let cancel = () => {};
      const deadline = new Promise<never>((_resolve, reject) => {
        cancel = clock.after(STOP_MILLISECONDS, () => reject(STOP_TIMEOUT));
      });
      const drained = (async () => {
        const closed = new Promise<void>((resolve, reject) => server.close((error) => {
          if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error);
          else resolve();
        }));
        const child = credentials.stop();
        for (const socket of downstreamSockets) socket.destroy();
        const drainUpstream = () => [...upstreamSockets].map((socket) => {
          const closed = new Promise<void>((resolve) => socket.once("close", resolve));
          socket.destroy();
          return closed;
        });
        await Promise.all([closed, child, Promise.allSettled(calls), ...drainUpstream()]);
        await Promise.all(drainUpstream());
      })();
      stopping = Promise.race([drained, deadline]).finally(() => cancel());
      return stopping;
    },
  };
}
