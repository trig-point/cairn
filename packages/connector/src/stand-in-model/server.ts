import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { buffer } from "node:stream/consumers";
import { LLMock } from "@copilotkit/aimock";
import { fakeModelTestAnswer, type AgentTestAnswer } from "@cairn/contract";

export type FakeModelKind = "claude" | "codex" | "gemini" | "muse";
export type FakeModelOptions = { port?: number; host?: string; token: string; passWord: string; server?: string; tool?: string; kind: FakeModelKind };
export type FakeModelHandle = { url: string; port: number; toolCalled: () => boolean; toolPassed: () => boolean; requests: () => number; stop: () => Promise<void> };

function addSequenceNumbers(stream: string): string {
  let sequence = 0;
  return stream.split("\n\n").map(frame =>
    frame.replace(/^data: (\{.*\})$/mu, (_match, raw: string) =>
      `data: ${JSON.stringify({ ...JSON.parse(raw) as Record<string, unknown>, sequence_number: sequence++ })}`),
  ).join("\n\n");
}

function fixGeminiRequest(body: Buffer): Buffer {
  try {
    const parsed = JSON.parse(body.toString("utf8")) as { contents?: { role?: string; parts?: { functionResponse?: unknown }[] }[] };
    if (!Array.isArray(parsed.contents)) return body;
    // aimock's dist/gemini.js:69-72 drops functionResponse parts unless role === "user".
    for (const content of parsed.contents) {
      if (content.role === "model" && Array.isArray(content.parts) && content.parts.some(part => part?.functionResponse !== undefined)) {
        content.role = "user";
      }
    }
    return Buffer.from(JSON.stringify(parsed), "utf8");
  } catch (error) {
    console.error(`stand-in-model bad gemini json: ${error instanceof Error ? error.message : String(error)}`);
    return body;
  }
}

function forwardHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (key === "host" || key === "content-length" || value === undefined) continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  return headers;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

/**
 * Loopback fake model backed by `@copilotkit/aimock@1.47.0` for Claude, Codex, Gemini and Muse.
 * Gaps handled here:
 * - `GET /muse-code/models` missing from `dist/route-registry.js`; auth delegates to `GET /v1/models` (`dist/server.js:2113-2114`).
 * - `/v1/responses` SSE omits `sequence_number` (`dist/responses.js:333,448,757,1156,1724`), rejected by Muse 1.5.5.
 * - Gemini `dist/gemini.js:69-72` drops `role: "model"` `functionResponse`; `dist/gemini.js:343,387,423,504,551,585,598` emits `FUNCTION_CALL`, rejected by agy 1.6.7.
 */
export async function startFakeModelServer(options: FakeModelOptions): Promise<FakeModelHandle> {
  if (options.token.trim().length === 0) throw new Error("Fake model token must not be empty");
  const serverName = options.server ?? "cairn-corpus";
  const toolName = options.tool ?? "index_status";
  const kind = options.kind;
  let requestCount = 0;
  let sawToolCall = false;
  let passedTool = false;

  const mock = new LLMock({ port: 0, host: "127.0.0.1", logLevel: "silent", responsesTools: "extended", auth: { apiKeys: [options.token] } });
  mock.on({}, request => {
    requestCount += 1;
    const answer: AgentTestAnswer = fakeModelTestAnswer(
      request.messages, request.tools ?? [], serverName, toolName, options.passWord, kind,
    );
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
    const headers = forwardHeaders(req);
    if (req.method === "GET" && pathname === "/muse-code/models") {
      const authCheck = await fetch(`${mock.url}/v1/models`, { headers });
      if (!authCheck.ok) { writeJson(res, authCheck.status, JSON.parse(await authCheck.text()) as unknown); return; }
      writeJson(res, 200, { data: [{ id: "muse-spark-1.1" }] });
      return;
    }
    const isGemini = pathname.includes(":generateContent") || pathname.includes(":streamGenerateContent");
    const rawBody = req.method === "GET" || req.method === "HEAD" ? undefined : await buffer(req);
    const body = rawBody !== undefined && isGemini ? fixGeminiRequest(rawBody) : rawBody;
    const upstream = await fetch(`${mock.url}${targetPath}`, {
      ...(req.method === undefined ? {} : { method: req.method }),
      headers,
      ...(body === undefined ? {} : { body }),
    });
    const contentType = upstream.headers.get("content-type") ?? "application/json";
    const text = await upstream.text();
    const out = pathname === "/v1/responses" && contentType.includes("text/event-stream")
      ? addSequenceNumbers(text)
      : isGemini ? text.replaceAll('"finishReason":"FUNCTION_CALL"', '"finishReason":"STOP"') : text;
    res.writeHead(upstream.status, { "content-type": contentType, "content-length": Buffer.byteLength(out) });
    res.end(out);
  };
  const proxy = createServer((req, res) => {
    void handleProxy(req, res).catch((error: unknown) => {
      console.error(`stand-in-model proxy error: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) writeJson(res, 502, { error: { message: "Proxy error" } });
      else res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => { proxy.off("error", reject); resolve(); });
  });
  const address = proxy.address();
  if (address === null || typeof address === "string") throw new Error("Fake model did not bind a TCP port");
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
