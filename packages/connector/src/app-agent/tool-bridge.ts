import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { MAXIMUM_TIMER_DELAY_MILLISECONDS } from "@cairn/contract/config";
import { APP_SURFACE_SCHEMAS as schemas } from "@cairn/contract/app-surface";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema, ListToolsRequestSchema, type CallToolRequest, type CallToolResult, type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { connectBridge, listenBridge, type BridgeEndpoint, type WorkerBinding } from "./tool-bridge-ipc.ts";

type Definition = ReturnType<typeof schemas.appDefinition.parse>;
type Event = ReturnType<typeof schemas.event.parse>;
type Suspension = Extract<Event, { type: "tool_call" | "question" }>;
type Callback = Extract<Suspension, { type: "tool_call" }>;
type Question = Extract<Suspension, { type: "question" }>;
type ToolResult = ReturnType<typeof schemas.toolResultRequest.parse>;
type Answer = ReturnType<typeof schemas.questionAnswerRequest.parse>;
type Call = CallToolRequest["params"];

export interface CorpusToolPort {
  search(args: ReturnType<typeof schemas.corpusSearchRequest.parse>, signal: AbortSignal): Promise<ReturnType<typeof schemas.corpusSearchResponse.parse>>;
  get(args: ReturnType<typeof schemas.corpusDocRequest.parse>, signal: AbortSignal): Promise<ReturnType<typeof schemas.corpusDocResponse.parse>>;
  list(args: ReturnType<typeof schemas.corpusListRequest.parse>, signal: AbortSignal): Promise<ReturnType<typeof schemas.corpusListResponse.parse>>;
}

type Settings = { definition: Definition; questions: boolean };
type Clock = { now(): number; at(deadline: number, fire: () => void): () => void };
type Job = { run: (finish: Finish, reject: Reject) => void; resolve: Finish; reject: Reject };
type Reject = (error: unknown) => void;
type Finish = (result: CallToolResult) => void;
type TurnOptions = {
  turnId: string; turnDeadlineAt: number; toolTimeoutMs: number; questionTimeoutMs: number;
  emit(event: Suspension): void; clock?: Clock;
};
const closed = () => failure("Turn closed");
const failure = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });
const success = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const systemClock: Clock = {
  now: Date.now,
  at(deadline, fire) {
    const delay = () => Math.max(0, deadline - Date.now());
    const tick = () => { if (delay() === 0) fire(); else timer = schedule(); };
    const schedule = () => setTimeout(tick, Math.min(delay(), MAXIMUM_TIMER_DELAY_MILLISECONDS));
    let timer = schedule();
    return () => clearTimeout(timer);
  },
};

export function createToolTurn(options: TurnOptions) {
  const clock = options.clock ?? systemClock;
  const queue: Job[] = [];
  const lifetime = new AbortController();
  const results = new Map<string, ToolResult>();
  const answers = new Map<string, Answer>();
  let active: Job | undefined;
  let open: { id: string; event: Suspension; deadline: number; finish: Finish; clear(): void } | undefined;
  const { turnId, turnDeadlineAt } = options;
  const clearDeadline = clock.at(turnDeadlineAt, () => stop());
  function stop(result = closed()) {
    clearDeadline();
    lifetime.abort();
    open?.clear();
    open = undefined;
    active?.resolve(result);
    active = undefined;
    for (const job of queue.splice(0)) job.resolve(closed());
  }
  function drain() {
    if (clock.now() >= turnDeadlineAt) stop();
    if (lifetime.signal.aborted || active !== undefined) return;
    const job = queue.shift();
    if (job === undefined) return;
    active = job;
    const settle = () => {
      if (active !== job) return false;
      open?.clear();
      open = undefined;
      active = undefined;
      queueMicrotask(drain);
      return true;
    };
    job.run(result => { if (settle()) job.resolve(result); }, error => { if (settle()) job.reject(error); });
  }
  function enqueue(run: Job["run"]): Promise<CallToolResult> {
    if (lifetime.signal.aborted) return Promise.resolve(closed());
    return new Promise((resolve, reject) => { queue.push({ run, resolve, reject }); drain(); });
  }
  function suspend(timeout: number, build: (id: string, expiresAt: string) => Suspension) {
    return enqueue((finish, reject) => {
      const id = randomUUID();
      const deadline = Math.min(clock.now() + timeout, turnDeadlineAt);
      const event = build(id, new Date(deadline).toISOString());
      open = { id, event, deadline, finish, clear: clock.at(deadline, () => finish(failure("Suspension expired"))) };
      try { options.emit(event); }
      catch (error) { reject(new Error("Could not emit suspension", { cause: error })); }
    });
  }
  function current(id: string) {
    if (clock.now() >= turnDeadlineAt) stop();
    if (open?.id !== id) return undefined;
    if (clock.now() < open.deadline) return open;
    open.finish(failure("Suspension expired"));
    return undefined;
  }
  return {
    stop: () => stop(),
    callback: (name: string, args: Callback["args"]) => suspend(options.toolTimeoutMs,
      (callId, expiresAt) => ({ type: "tool_call", turnId, callId, expiresAt, name, args })),
    question: (args: Pick<Question, "prompt" | "mode" | "options" | "allowFreeText">) => suspend(options.questionTimeoutMs,
      (questionId, expiresAt) => ({ ...args, type: "question", turnId, questionId, expiresAt })),
    corpus: (run: (signal: AbortSignal) => Promise<unknown>) => enqueue((finish, reject) => {
      void Promise.resolve().then(() => { lifetime.signal.throwIfAborted(); return run(lifetime.signal); })
        .then(value => finish(success(value))).catch(reject);
    }),
    submitToolResult(callId: string, input: ToolResult) {
      const payload = schemas.toolResultRequest.parse(input);
      const previous = results.get(callId);
      if (previous !== undefined) return isDeepStrictEqual(previous, payload)
        ? { accepted: true as const, idempotent: true, endedTurn: previous.endTurn === true } : { code: "tool_result_conflict" as const };
      const pending = current(callId);
      if (pending?.event.type !== "tool_call") return { code: "tool_call_closed" as const };
      results.set(callId, payload);
      const result = payload.ok ? success(payload.result) : failure(payload.error);
      if (payload.endTurn === true) stop(result);
      else pending.finish(result);
      return { accepted: true as const, endedTurn: payload.endTurn === true };
    },
    submitQuestionAnswer(questionId: string, input: Answer) {
      const payload = schemas.questionAnswerRequest.parse(input);
      const previous = answers.get(questionId);
      if (previous !== undefined) return isDeepStrictEqual(previous, payload)
        ? { accepted: true as const, idempotent: true } : { code: "idempotency_conflict" as const };
      const pending = current(questionId);
      if (pending?.event.type !== "question") return { code: "question_closed" as const };
      const event = pending.event;
      const valid = "freeText" in payload ? event.allowFreeText
        : (event.mode === "multi" || payload.selectedIds.length === 1)
          && new Set(payload.selectedIds).size === payload.selectedIds.length
          && payload.selectedIds.every(id => event.options.some(option => option.id === id));
      if (!valid) return { code: "validation_failed" as const };
      answers.set(questionId, payload);
      pending.finish(success(payload));
      return { accepted: true as const };
    },
  };
}

const askSchema = schemas.event.options[3].pick({ prompt: true, mode: true, options: true, allowFreeText: true });
const builtins = {
  ask_user: { description: "Ask the user a structured question", schema: askSchema },
  corpus_search: { description: "Search granted corpus sections", schema: schemas.corpusSearchRequest },
  corpus_get: { description: "Read a granted corpus document", schema: schemas.corpusDocRequest },
  corpus_list: { description: "List granted corpus documents", schema: schemas.corpusListRequest },
};

function bridgeServer(settings: Settings, invoke: (call: Call, signal: AbortSignal) => Promise<CallToolResult>) {
  const tools = new Map<string, { tool: Tool; valid(args: unknown): boolean }>();
  const validator = new Ajv2020({ strict: false, validateFormats: false, ownProperties: true, addUsedSchema: false });
  for (const { name, description, inputSchema } of settings.definition.tools) {
    if (Object.hasOwn(builtins, name) || tools.has(name) || inputSchema.type !== "object") throw new Error("Invalid pinned tool");
    const validate = validator.compile(inputSchema);
    if ("$async" in validate && validate.$async === true) throw new Error("Invalid pinned tool schema");
    tools.set(name, { tool: { name, description, inputSchema: inputSchema as Tool["inputSchema"] }, valid: args => validate(args) === true });
  }
  for (const [name, { description, schema }] of Object.entries(builtins)) {
    const enabled = name === "ask_user" ? settings.questions : settings.definition.corpusGrants.length > 0;
    if (enabled) tools.set(name, {
      tool: { name, description, inputSchema: schema.toJSONSchema({ unrepresentable: "any" }) as Tool["inputSchema"] },
      valid: args => schema.safeParse(args).success,
    });
  }
  const server = new Server({ name: "cairn-app-agent", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...tools.values()].map(({ tool }) => tool) }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const tool = tools.get(params.name);
    if (tool === undefined) return failure("Tool unavailable");
    const args = params.arguments ?? {};
    try {
      return tool.valid(args) ? await invoke({ ...params, arguments: args }, signal) : failure("Invalid tool arguments");
    } catch (error) {
      throw new Error("Tool request failed", { cause: error });
    }
  });
  return server;
}

type Turn = ReturnType<typeof createToolTurn>;

export async function startToolBridge(binding: WorkerBinding, settings: Settings, getTurn: () => Turn | undefined, corpus: CorpusToolPort) {
  const server = bridgeServer(settings, async ({ name, arguments: args }) => {
    const turn = getTurn();
    if (turn === undefined) return closed();
    switch (name) {
      case "ask_user": return turn.question(askSchema.parse(args));
      case "corpus_search": return turn.corpus(signal => corpus.search(schemas.corpusSearchRequest.parse(args), signal));
      case "corpus_get": return turn.corpus(signal => corpus.get(schemas.corpusDocRequest.parse(args), signal));
      case "corpus_list": return turn.corpus(signal => corpus.list(schemas.corpusListRequest.parse(args), signal));
      default: return turn.callback(name, args as Callback["args"]);
    }
  });
  return listenBridge(binding, server, () => getTurn()?.stop());
}

export async function runToolBridge(endpoint: BridgeEndpoint, settings: Settings, transport = new StdioServerTransport()) {
  const client = await connectBridge(endpoint);
  try {
    const server = bridgeServer(settings, (call, signal) => client.call(call, signal));
    await server.connect(transport);
    return { close: async () => { client.close(); await server.close(); } };
  } catch (error) {
    client.close();
    throw error;
  }
}

if (import.meta.main) {
  try {
    const path = process.argv[2];
    if (path === undefined) throw new Error("Bridge config path required");
    const { endpoint, definition, questions } = JSON.parse(await readFile(path, "utf8")) as Settings & { endpoint: BridgeEndpoint };
    const bridge = await runToolBridge(endpoint, { definition: schemas.appDefinition.parse(definition), questions: questions === true });
    process.stdin.once("end", () => { void bridge.close().catch(reportBridgeFailure); });
  } catch (error) {
    reportBridgeFailure(error);
  }
}

function reportBridgeFailure(error: unknown) {
  process.stderr.write(new Error("App tool bridge failed\n", { cause: error }).message);
  process.exitCode = 1;
}
