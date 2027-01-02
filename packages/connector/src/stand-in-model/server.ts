import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { fakeModelTestAnswer, type AgentTestAnswer, type AgentTestMessage, type AgentTestTool } from "@cairn/contract";

export type FakeModelKind = "claude" | "codex" | "gemini" | "muse";
export type FakeModelOptions = { port?: number; host?: string; token: string; passWord: string; server?: string; tool?: string; kind?: FakeModelKind };
export type FakeModelHandle = { url: string; port: number; toolCalled: () => boolean; toolPassed: () => boolean; requests: () => number; stop: () => Promise<void> };

function matchesToken(req: IncomingMessage, expected: Buffer): boolean {
  const candidates: string[] = [];
  if (typeof req.headers.authorization === "string") {
    const match = /^(?:Bearer|Key)[ \t]+(.+)$/iu.exec(req.headers.authorization.trim());
    if (match?.[1] !== undefined) candidates.push(match[1].trim());
  }
  for (const header of ["x-api-key", "x-goog-api-key", "api-key"] as const) {
    const value = req.headers[header];
    if (typeof value === "string" && value.trim().length > 0) candidates.push(value.trim());
  }
  return candidates.length > 0 && candidates.every(candidate => {
    const actual = Buffer.from(candidate, "utf8");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  });
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function writeSse(res: ServerResponse, events: readonly string[]): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const event of events) res.write(event);
  res.end();
}

const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`stand-in-model bad json: ${reason}`);
    return undefined;
  }
}

function anthropicEntry(entry: unknown): AgentTestMessage[] {
  const msg = entry as { role?: unknown; content?: unknown };
  if (msg?.role === "assistant" && Array.isArray(msg.content)) {
    const use = msg.content.find((part: { type?: unknown }) => part?.type === "tool_use") as { id?: string; name?: string } | undefined;
    if (use?.id !== undefined) return [{ role: "assistant", content: null, tool_calls: [{ id: use.id, function: { name: use.name ?? "" } }] }];
  }
  if (msg?.role === "user" && Array.isArray(msg.content)) {
    const results = (msg.content as { type?: unknown; tool_use_id?: unknown; content?: unknown }[])
      .filter(part => part?.type === "tool_result" && typeof part.tool_use_id === "string")
      .map(item => ({ role: "tool", tool_call_id: item.tool_use_id as string, content: item.content }));
    if (results.length > 0) return results;
  }
  return typeof msg?.role === "string" ? [{ role: msg.role, content: msg.content }] : [];
}

function normalizeAnthropic(body: Record<string, unknown>): { messages: AgentTestMessage[]; tools: AgentTestTool[] } {
  const tools = (Array.isArray(body.tools) ? body.tools : []).flatMap(entry => {
    const name = (entry as { name?: unknown })?.name;
    return typeof name === "string" ? [{ function: { name } }] : [];
  });
  return { messages: (Array.isArray(body.messages) ? body.messages : []).flatMap(anthropicEntry), tools };
}

function responsesTool(entry: unknown): AgentTestTool[] {
  const tool = entry as { type?: unknown; name?: unknown; tools?: unknown };
  if (tool?.type === "namespace" && typeof tool.name === "string" && Array.isArray(tool.tools)) {
    return tool.tools.flatMap(inner => {
      const name = (inner as { name?: unknown })?.name;
      return typeof name === "string" ? [{ namespace: tool.name as string, function: { name } }] : [];
    });
  }
  return typeof tool?.name === "string" ? [{ function: { name: tool.name } }] : [];
}

function responsesItem(entry: unknown): AgentTestMessage[] {
  const item = entry as { type?: unknown; role?: unknown; content?: unknown; call_id?: unknown; name?: unknown; namespace?: unknown; output?: unknown };
  if (item?.type === "function_call" && typeof item.call_id === "string" && typeof item.name === "string") {
    const fullName = typeof item.namespace === "string" && !item.name.includes(".") ? `${item.namespace}.${item.name}` : item.name;
    return [{ role: "assistant", content: null, tool_calls: [{ id: item.call_id, function: { name: fullName } }] }];
  }
  if (item?.type === "function_call_output" && typeof item.call_id === "string") {
    return [{ role: "tool", tool_call_id: item.call_id, content: item.output }];
  }
  return typeof item?.role === "string" ? [{ role: item.role, content: item.content }] : [];
}

function normalizeResponses(body: Record<string, unknown>): { messages: AgentTestMessage[]; tools: AgentTestTool[] } {
  const input = Array.isArray(body.input) ? body.input : typeof body.input === "string" ? [{ role: "user", content: body.input }] : [];
  return { messages: input.flatMap(responsesItem), tools: (Array.isArray(body.tools) ? body.tools : []).flatMap(responsesTool) };
}

function normalizeGemini(body: Record<string, unknown>): { messages: AgentTestMessage[]; tools: AgentTestTool[] } {
  const tools = (Array.isArray(body.tools) ? body.tools : []).flatMap(entry => {
    const decls = (entry as { functionDeclarations?: unknown })?.functionDeclarations;
    return Array.isArray(decls) ? decls.flatMap(decl => typeof (decl as { name?: unknown })?.name === "string" ? [{ function: { name: (decl as { name: string }).name } }] : []) : [];
  });
  const messages: AgentTestMessage[] = [];
  let counter = 0;
  for (const content of Array.isArray(body.contents) ? body.contents : []) {
    const role = (content as { role?: unknown })?.role === "model" ? "assistant" : "user";
    for (const part of Array.isArray((content as { parts?: unknown })?.parts) ? (content as { parts: unknown[] }).parts : []) {
      const rec = part as { functionCall?: { id?: string; name?: string }; functionResponse?: { id?: string; name?: string; response?: unknown }; text?: string };
      if (rec?.functionCall?.name !== undefined) {
        messages.push({ role: "assistant", content: null, tool_calls: [{ id: rec.functionCall.id ?? `call_gemini_${counter++}`, function: { name: rec.functionCall.name } }] });
      } else if (rec?.functionResponse?.name !== undefined) {
        const prior = [...messages].reverse().find(msg => msg.role === "assistant" && msg.tool_calls?.[0]?.function?.name === rec.functionResponse?.name);
        messages.push({ role: "tool", tool_call_id: rec.functionResponse.id ?? prior?.tool_calls?.[0]?.id ?? `call_gemini_${counter++}`, content: rec.functionResponse.response });
      } else if (typeof rec?.text === "string") messages.push({ role, content: rec.text });
    }
  }
  return { messages, tools };
}

function responsesPayload(answer: AgentTestAnswer, model: string, seq: number) {
  const isTool = "toolCalls" in answer;
  const call = isTool ? answer.toolCalls[0]! : undefined;
  const item = isTool
    ? { id: `fc_fake_${seq}`, type: "function_call", call_id: `call_fake_${seq}`, name: call!.name, ...(call!.namespace === undefined ? {} : { namespace: call!.namespace }), arguments: call!.arguments, status: "completed" }
    : { id: `msg_fake_${seq}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: answer.content, annotations: [] }] };
  const bodyEvents = isTool
    ? [
        { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
        { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: call!.arguments },
        { type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: call!.arguments },
        { type: "response.output_item.done", output_index: 0, item },
      ]
    : [
        { type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } },
        { type: "response.content_part.added", output_index: 0, content_index: 0, item_id: item.id, part: { type: "output_text", text: "", annotations: [] } },
        { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: answer.content },
        { type: "response.output_text.done", output_index: 0, content_index: 0, item_id: item.id, text: answer.content },
        { type: "response.content_part.done", output_index: 0, content_index: 0, item_id: item.id, part: (item.content as unknown[])[0] },
        { type: "response.output_item.done", output_index: 0, item },
      ];
  const response = { id: `resp_fake_${seq}`, object: "response", created_at: Math.floor(Date.now() / 1000), model, status: "completed", output: [item], usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } };
  const all = [{ type: "response.created", response: { ...response, status: "in_progress", output: [] } }, { type: "response.in_progress", response: { ...response, status: "in_progress", output: [] } }, ...bodyEvents, { type: "response.completed", response }];
  // Muse 1.5.5 rejects Responses SSE frames without an incrementing sequence_number.
  return { response, events: all.map((event, index) => sse(String(event.type), { ...event, sequence_number: index })) };
}

function anthropicPayload(answer: AgentTestAnswer, model: string, seq: number) {
  const isTool = "toolCalls" in answer;
  const block = isTool
    ? { type: "tool_use", id: `toolu_fake_${seq}`, name: answer.toolCalls[0]!.name, input: JSON.parse(answer.toolCalls[0]!.arguments) as unknown }
    : { type: "text", text: answer.content };
  const body = { id: `msg_fake_${seq}`, type: "message", role: "assistant", model, content: [block], stop_reason: isTool ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } };
  const delta = isTool ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: block.text };
  return {
    body,
    events: [
      sse("message_start", { type: "message_start", message: { ...body, content: [], stop_reason: null } }),
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: isTool ? { ...block, input: {} } : { type: "text", text: "" } }),
      sse("content_block_delta", { type: "content_block_delta", index: 0, delta }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: body.stop_reason, stop_sequence: null }, usage: { output_tokens: 0 } }),
      sse("message_stop", { type: "message_stop" }),
    ],
  };
}

/** Starts a loopback fake model answering Claude, Codex, Gemini and Muse requests. */
export async function startFakeModelServer(options: FakeModelOptions): Promise<FakeModelHandle> {
  const expectedToken = Buffer.from(options.token, "utf8");
  if (expectedToken.length === 0) throw new Error("Fake model token must not be empty");
  const serverName = options.server ?? "cairn-corpus";
  const toolName = options.tool ?? "index_status";
  const kind = options.kind ?? "codex";
  let requestCount = 0;
  let sawToolCall = false;
  let passedTool = false;
  const record = (messages: readonly AgentTestMessage[], answer: AgentTestAnswer): void => {
    if ("toolCalls" in answer && answer.toolCalls.some(call => call.name !== "ToolSearch")) sawToolCall = true;
    if ("content" in answer && answer.content === options.passWord && messages.some(msg => msg.role === "tool")) passedTool = true;
  };
  const sendModelReply = (res: ServerResponse, method: string, pathname: string, body: Record<string, unknown>): void => {
    requestCount += 1;
    const model = typeof body.model === "string" ? body.model : "stand-in";
    if (method === "POST" && pathname === "/v1/messages") {
      const { messages, tools } = normalizeAnthropic(body);
      const answer = fakeModelTestAnswer(messages, tools, serverName, toolName, options.passWord, "claude");
      record(messages, answer);
      const { body: payload, events } = anthropicPayload(answer, model, requestCount);
      if (body.stream === true) writeSse(res, events); else writeJson(res, 200, payload);
      return;
    }
    if (method === "POST" && pathname === "/v1/responses") {
      const { messages, tools } = normalizeResponses(body);
      const answer = fakeModelTestAnswer(messages, tools, serverName, toolName, options.passWord, kind === "muse" || model.includes("muse") ? "muse" : "codex");
      record(messages, answer);
      const { response, events } = responsesPayload(answer, model, requestCount);
      if (body.stream === true) writeSse(res, events); else writeJson(res, 200, response);
      return;
    }
    if (method === "POST" && (pathname.includes(":generateContent") || pathname.includes(":streamGenerateContent"))) {
      const { messages, tools } = normalizeGemini(body);
      const answer = fakeModelTestAnswer(messages, tools, serverName, toolName, options.passWord, "gemini");
      record(messages, answer);
      const parts = "toolCalls" in answer
        ? [{ functionCall: { id: `call_gemini_${requestCount}`, name: answer.toolCalls[0]!.name, args: JSON.parse(answer.toolCalls[0]!.arguments) as unknown } }]
        : [{ text: answer.content }];
      const payload = { candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] };
      if (pathname.includes(":streamGenerateContent")) writeSse(res, [`data: ${JSON.stringify(payload)}\n\n`]); else writeJson(res, 200, payload);
      return;
    }
    writeJson(res, 404, { error: { message: `Unknown path: ${pathname}` } });
  };
  const server = createServer(async (req, res) => {
    const pathname = URL.parse(req.url ?? "/", "http://127.0.0.1")?.pathname ?? "/";
    if (req.method === "GET" && pathname === "/health") { writeJson(res, 200, { ok: true, toolCalled: sawToolCall, toolPassed: passedTool, requests: requestCount }); return; }
    if (!matchesToken(req, expectedToken)) { writeJson(res, 401, { error: { message: "Invalid API key", type: "authentication_error" } }); return; }
    if (req.method === "GET" && pathname === "/muse-code/models") { writeJson(res, 200, { data: [{ id: "muse-spark-1.1" }] }); return; }
    if (pathname.startsWith("/muse-code/config")) { writeJson(res, 404, { error: { message: "Not found" } }); return; }
    if (req.method === "GET" && pathname === "/v1/models") { writeJson(res, 200, { data: [{ id: "stand-in", object: "model" }] }); return; }
    const body = await readJsonBody(req);
    if (body === undefined) { writeJson(res, 400, { error: { message: "Invalid JSON body" } }); return; }
    sendModelReply(res, req.method ?? "GET", pathname, body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Fake model did not bind a TCP port");
  return {
    url: `http://127.0.0.1:${address.port}`, port: address.port,
    toolCalled: () => sawToolCall, toolPassed: () => passedTool, requests: () => requestCount,
    stop: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
