import { Agent, createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { LLMock } from "@copilotkit/aimock";
import { fakeModelTestAnswer } from "@cairn/contract";

export type FakeModelKind = "claude" | "codex";
type TimeoutClock = { setTimeout: (callback: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void };
export type FakeModelOptions = {
  port?: number; host?: string; token: string; passWord: string; kind: FakeModelKind; requestTimeoutMs?: number; clock?: TimeoutClock;
};
export type FakeModelHandle = { url: string; port: number; toolCalled: () => boolean; toolPassed: () => boolean; requests: () => number; stop: () => Promise<void> };

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_CLOCK: TimeoutClock = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => { clearTimeout(handle as ReturnType<typeof setTimeout>); },
};

const DIRECT_AGENT = new Agent({ keepAlive: false });

function readStream(stream: IncomingMessage, signal: AbortSignal): Promise<Buffer> {
  if (signal.aborted) return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
    };
    const onAbort = () => { cleanup(); reject(new DOMException("The operation was aborted.", "AbortError")); };
    const onData = (chunk: Buffer) => { chunks.push(chunk); };
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks)); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    signal.addEventListener("abort", onAbort, { once: true });
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
  });
}

function sendDirect(parsed: URL, method: string, headers: OutgoingHttpHeaders, body: Buffer | undefined, signal: AbortSignal): Promise<{ status: number; contentType: string; text: string }> {
  return new Promise((resolve, reject) => {
    const out = httpRequest({
      hostname: parsed.hostname, port: parsed.port, path: `${parsed.pathname}${parsed.search}`,
      method, headers: body === undefined ? headers : { ...headers, "content-length": Buffer.byteLength(body) },
      agent: DIRECT_AGENT, signal,
    }, upstream => {
      const contentType = upstream.headers["content-type"] ?? "application/json";
      readStream(upstream, signal).then(data => { resolve({ status: upstream.statusCode ?? 502, contentType, text: data.toString("utf8") }); }, reject);
    });
    out.once("error", reject);
    if (body !== undefined) out.write(body);
    out.end();
  });
}

export async function proxyWithTimeout(
  url: string, req: IncomingMessage, res: ServerResponse, timeoutMs: number, clock: TimeoutClock = DEFAULT_CLOCK,
): Promise<void> {
  const controller = new AbortController();
  const timer = clock.setTimeout(() => { controller.abort(); }, timeoutMs);
  try {
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readStream(req, controller.signal);
    const upstream = await sendDirect(new URL(url), req.method ?? "GET", forwardHeaders(req), body, controller.signal);
    res.writeHead(upstream.status, { "content-type": upstream.contentType, "content-length": Buffer.byteLength(upstream.text) });
    res.end(upstream.text);
  } catch (error) {
    console.error(`stand-in-model proxy error: ${error instanceof Error ? error.message : String(error)}`);
    if (res.headersSent) { res.end(); return; }
    const timedOut = error instanceof Error && error.name === "AbortError";
    res.setHeader("connection", "close");
    writeJson(res, timedOut ? 504 : 502, { error: { message: timedOut ? "Upstream request timed out" : "Proxy error" } });
  } finally {
    clock.clearTimeout(timer);
  }
}

function forwardHeaders(req: IncomingMessage): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (key === "host" || key === "content-length" || value === undefined) continue;
    headers[key] = value;
  }
  return headers;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

/** Loopback fake model backed by `@copilotkit/aimock@1.47.0` for Claude and Codex. */
export async function startFakeModelServer(options: FakeModelOptions): Promise<FakeModelHandle> {
  if (options.token.trim().length === 0) throw new Error("Fake model token must not be empty");
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const clock = options.clock ?? DEFAULT_CLOCK;
  let requestCount = 0;
  let sawToolCall = false;
  let passedTool = false;

  const mock = new LLMock({ port: 0, host: "127.0.0.1", logLevel: "silent", responsesTools: "extended", auth: { apiKeys: [options.token] } });
  mock.on({}, request => {
    requestCount += 1;
    const answer = fakeModelTestAnswer(request.messages, request.tools ?? [], "cairn-corpus", "index_status", options.passWord);
    if ("toolCalls" in answer && answer.toolCalls.some(call => call.name !== "ToolSearch")) sawToolCall = true;
    if ("content" in answer && answer.content === options.passWord && request.messages.some(msg => msg.role === "tool")) passedTool = true;
    return answer;
  });
  await mock.start();

  const handleProxy = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const targetPath = req.url ?? "/";
    const pathname = URL.parse(targetPath, "http://127.0.0.1")?.pathname ?? "/";
    if (req.method === "GET" && pathname === "/health") {
      writeJson(res, 200, { ok: true, toolCalled: sawToolCall, toolPassed: passedTool, requests: requestCount });
      return;
    }
    if (pathname.startsWith("/__aimock") || pathname === "/v1/_requests" || pathname === "/metrics" || pathname === "/ready") {
      writeJson(res, 404, { error: { message: "Not found" } });
      return;
    }
    await proxyWithTimeout(`${mock.url}${targetPath}`, req, res, timeoutMs, clock);
  };
  const proxy = createServer((req, res) => {
    void handleProxy(req, res).catch((error: unknown) => { console.error(error); });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      proxy.once("error", reject);
      proxy.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => { proxy.off("error", reject); resolve(); });
    });
  } catch (error) {
    await mock.stop();
    throw error;
  }
  const address = proxy.address();
  if (address === null || typeof address === "string") { await mock.stop(); throw new Error("Fake model did not bind a TCP port"); }
  return {
    url: `http://127.0.0.1:${address.port}`, port: address.port,
    toolCalled: () => sawToolCall, toolPassed: () => passedTool, requests: () => requestCount,
    stop: async () => {
      proxy.closeAllConnections();
      await new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve()));
      await mock.stop();
    },
  };
}
