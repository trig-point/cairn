import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { APP_KEY_PREFIX, type APP_SURFACE_SCHEMAS } from "@cairn/contract/app-surface";
import { MAXIMUM_TIMER_DELAY_MILLISECONDS } from "@cairn/contract/config";
import { checkCheckoutStartup, resolveReviewExecutable, reviewMachinePolicy } from "@cairn/critic-harness";
import { securePrivateDirectory, startWindowsJobTool } from "@cairn/host-service";
import type { FleetGatewayFollower } from "../fleet-gateway-follower.ts";
import { openReviewClaudeRoute } from "../model-gateway/launch-route.ts";
import { createToolTurn, startToolBridge, type CorpusToolPort } from "./tool-bridge.ts";
type Definition = ReturnType<typeof APP_SURFACE_SCHEMAS.appDefinition.parse>;
type Event = ReturnType<typeof APP_SURFACE_SCHEMAS.event.parse>;
type Reason = Extract<Event, { type: "turn_done" }>["reason"];
type Clock = NonNullable<Parameters<typeof createToolTurn>[0]["clock"]>;
type ToolTurn = ReturnType<typeof createToolTurn>;
type Input = {
  conversationId: string; turnId: string; definition: Definition; questions: boolean;
  text: string; contextNote?: string; emit: (event: Event) => void;
};
type Options = {
  config: Parameters<typeof openReviewClaudeRoute>[0];
  fleetGateway?: Pick<FleetGatewayFollower, "countedRoute" | "gatewaysMoving"> | undefined;
  corpus: CorpusToolPort; held?: () => string | undefined; chatsRoot?: string; launcher?: AppAgentLauncher;
  openRoute?: typeof openReviewClaudeRoute;
  checkPolicy?: typeof checkPolicy;
  clock?: Clock; remove?: (path: string) => Promise<void>; retryWait?: (ms: number) => Promise<void>;
};
type Launch = { executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal };
type Frame = {
  type?: string; subtype?: string; is_error?: boolean;
  response?: { subtype?: string; request_id?: string };
  message?: { content?: { type?: string; text?: string; id?: string; name?: string; tool_use_id?: string }[] };
};
type ActiveTurn = { bridge: ToolTurn; read(frame: Frame): void; finish(reason: Reason): void };
type Json = Extract<Event, { type: "tool_call" }>["args"];
type Chat = { version: number; sessionId: string; resume: boolean; busy: boolean; worker?: Worker; purge?: Promise<void> };
type Worker = { active?: ActiveTurn; clearIdle?: () => void } & ReturnType<typeof newWorker>;
const server = "cairn_app";
const bridgeScript = fileURLToPath(new URL("../../dist/app-agent/tool-bridge.js", import.meta.url));
const appKey = new RegExp(APP_KEY_PREFIX + "[A-Za-z0-9_-]+", "gu");
const refuse = (code: "claude_route_unavailable" | "definition_mismatch" | "turn_in_progress") => Object.assign(new Error(code), { code });
const systemClock: Clock = {
  now: Date.now,
  at(deadline, fire) {
    const remaining = () => Math.max(0, deadline - Date.now());
    const tick = () => { if (remaining() === 0) fire(); else timer = schedule(); };
    const schedule = () => setTimeout(tick, Math.min(remaining(), MAXIMUM_TIMER_DELAY_MILLISECONDS)).unref();
    let timer = schedule();
    return () => clearTimeout(timer);
  },
};
function launchClaude({ executable, args, cwd, env, signal }: Launch) {
  if (process.platform === "win32") {
    // The Windows atomic job has a two-hour session ceiling (host-service/windows-atomic-budget.ts).
    const job = startWindowsJobTool({ executable, args, cwd, env, signal, runMs: 2 * 60 * 60 * 1_000 });
    return { ...job, exited: job.exited.then(exit => exit.cleanup || exit.gone === true || exit.receipt === undefined && exit.gone === undefined
      ? undefined : Promise.reject(new Error("Claude Job cleanup failed"))) };
  }
  const child = spawn(executable, args, { cwd, env, detached: true, stdio: "pipe", windowsHide: true });
  const started = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<void>();
  const stop = () => {
    if (child.pid === undefined) return;
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") exited.reject(error); }
  };
  child.once("spawn", () => started.resolve());
  child.once("error", error => started.reject(error));
  child.once("exit", () => { if (!signal.aborted) stop(); });
  child.once("close", () => { signal.removeEventListener("abort", stop); exited.resolve(); });
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, started: started.promise, exited: exited.promise };
}
export type AppAgentLauncher = { kind: "claude"; executable: string; prefixArgs?: string[] };
function newWorker() {
  const controller = new AbortController();
  const ready = Promise.withResolvers<{ send: (frame: object) => void; scrub: (text: string) => string; disconnect: () => boolean }>();
  return { controller, ready, done: Promise.withResolvers<void>() };
}
function checkPolicy(cwd: string, home: string, profile: string) {
  if (reviewMachinePolicy("claude", home, profile) !== "allowed") throw new Error("Claude machine policy refused");
  checkCheckoutStartup(cwd, home);
}
async function privateDirectory(path: string) {
  await securePrivateDirectory(path);
  const info = await lstat(path);
  const insecure = process.platform !== "win32" && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0);
  if (!info.isDirectory() || insecure) throw new Error("App agent directory is not private");
}
function argsFor(input: Input, mcpPath: string, chat: Chat) {
  const { definition } = input;
  const tools = definition.tools.map(tool => tool.name);
  if (input.questions) tools.push("ask_user");
  if (definition.corpusGrants.length > 0) tools.push("corpus_search", "corpus_get", "corpus_list");
  if (tools.some(name => !/^[a-z0-9_.-]+$/iu.test(name))) throw new Error("Invalid Claude tool name");
  return ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--restricted", "--tools", "",
    "--strict-mcp-config", "--mcp-config", mcpPath, "--allowedTools", tools.map(name => `mcp__${server}__${name}`).join(","),
    "--permission-mode", "dontAsk", "--setting-sources", "", "--disable-slash-commands",
    "--system-prompt", definition.systemPrompt, "--system-prompt-snapshot", "on", "--model", definition.model,
    "--effort", definition.effort, chat.resume ? "--resume" : "--session-id", chat.sessionId];
}
function scrubber(routeEnv: Record<string, string>, bridgeToken: string) {
  const secrets = [bridgeToken, ...Object.entries(routeEnv).filter(([name]) => /TOKEN|KEY|SECRET|PASSWORD/iu.test(name)).map(([, value]) => value)]
    .filter(Boolean).sort((left, right) => right.length - left.length);
  return (text: string) => secrets.reduce((clean, secret) => clean.replaceAll(secret, "[redacted]"), text).replace(appKey, "[redacted]");
}
function scrubJson(value: Json, scrub: (text: string) => string): Json {
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) return value.map(item => scrubJson(item, scrub));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrub(key), scrubJson(item, scrub)]));
}
function startWorkerTurn(worker: Worker, chat: Chat, input: Input, clock: Clock, { send, scrub, disconnect }: Awaited<Worker["ready"]["promise"]>) {
  const { turnId, emit, definition } = input;
  const limits = definition.limits;
  const turnDeadlineAt = clock.now() + limits.turnTimeoutMs;
  const completed = Promise.withResolvers<Reason>();
  const toolUses: { id: string; name: string }[] = [];
  const callbacks = new Map<string, { name: string; toolId?: string }>();
  let ending: { callId: string; interruptId: string; sent: boolean; acknowledged: boolean; resulted: boolean } | undefined;
  let output = "";
  function matchTools() {
    for (const callback of callbacks.values()) {
      if (callback.toolId !== undefined) continue;
      const index = toolUses.findIndex(use => use.name === `mcp__${server}__${callback.name}`);
      if (index >= 0) callback.toolId = toolUses.splice(index, 1)[0]!.id;
    }
  }
  const bridge = createToolTurn({ turnId, turnDeadlineAt, toolTimeoutMs: limits.turnTimeoutMs,
    questionTimeoutMs: limits.questionTimeoutMs, clock, emit(event) {
      if (event.type === "tool_call") {
        callbacks.set(event.callId, { name: event.name });
        matchTools();
        emit({ ...event, args: scrubJson(event.args, scrub) });
      } else emit({ ...event, prompt: scrub(event.prompt),
        options: event.options.map(option => ({ ...option, label: scrub(option.label),
          ...(option.description === undefined ? {} : { description: scrub(option.description) }) })) });
    },
  });
  const clearDeadline = clock.at(turnDeadlineAt, () => {
    emit({ type: "error", turnId, code: "turn_timeout", message: "Claude turn timed out" });
    worker.controller.abort();
  });
  function finish(reason: Reason) {
    if (worker.active?.bridge !== bridge) return;
    delete worker.active;
    bridge.stop();
    clearDeadline();
    if (reason === "completed" || reason === "tool_ended_turn") chat.resume = true;
    if (reason === "tool_ended_turn") worker.controller.abort();
    else if (!worker.controller.signal.aborted && reason !== "stopped") {
      worker.clearIdle = clock.at(clock.now() + limits.idleStopMs, () => worker.controller.abort());
    }
    chat.busy = false;
    completed.resolve(reason);
    if (output !== "") emit({ type: "text_delta", turnId, delta: scrub(output) });
    emit({ type: "turn_done", turnId, reason });
  }
  function readEnding(frame: Frame, interrupt: NonNullable<typeof ending>) {
    const toolId = callbacks.get(interrupt.callId)?.toolId;
    if (!interrupt.sent && toolId !== undefined && frame.type === "user"
      && frame.message?.content?.some(block => block.type === "tool_result" && block.tool_use_id === toolId)) {
      interrupt.sent = true;
      send({ type: "control_request", request_id: interrupt.interruptId, request: { subtype: "interrupt" } });
    }
    if (frame.type === "control_response" && frame.response?.request_id === interrupt.interruptId) {
      if (frame.response.subtype !== "success") { worker.controller.abort(); return; }
      interrupt.acknowledged = true;
    }
    if (frame.type === "result" && frame.subtype !== "error_during_execution") { worker.controller.abort(); return; }
    if (frame.type === "result") interrupt.resulted = true;
    if (interrupt.acknowledged && interrupt.resulted) finish("tool_ended_turn");
  }
  worker.active = { bridge, finish, read(frame) {
    const content = frame.message?.content;
    if (frame.type === "assistant" && Array.isArray(content)) {
      for (const block of content) {
        if (ending === undefined && block.type === "text" && typeof block.text === "string") output += block.text;
        if (block.type === "tool_use" && typeof block.name === "string" && typeof block.id === "string") {
          toolUses.push({ id: block.id, name: block.name });
        }
      }
      matchTools();
    }
    if (ending !== undefined) readEnding(frame, ending);
    else if (frame.type === "result") finish(frame.subtype === "success" && frame.is_error === false ? "completed" : "failed");
  } };
  const context = input.contextNote?.replace(/<\/app_context_data>/giu, "&lt;/app_context_data&gt;");
  send({ type: "user", parent_tool_use_id: null, message: { role: "user",
    content: context === undefined ? input.text : `<app_context_data>\n${context}\n</app_context_data>\n${input.text}` } });
  return {
    completed: completed.promise,
    submitQuestionAnswer: (questionId: string, payload: Parameters<ToolTurn["submitQuestionAnswer"]>[1]) =>
      bridge.submitQuestionAnswer(questionId, payload),
    submitToolResult(callId: string, payload: Parameters<ToolTurn["submitToolResult"]>[1]) {
      const result = bridge.submitToolResult(callId, payload);
      if ("accepted" in result && "endedTurn" in result && result.endedTurn && !("idempotent" in result)) {
        ending = { callId, interruptId: randomUUID(), sent: false, acknowledged: false, resulted: false };
        // Close the gateway before the settled MCP result can start another model request.
        if (!disconnect()) worker.controller.abort();
      }
      return result;
    },
  };
}
export function createAppAgentSupervisor(options: Options) {
  const clock = options.clock ?? systemClock;
  const chats = new Map<string, Chat>();
  const root = resolve(options.chatsRoot ?? join(options.config.paths.stateRoot, "app-agent-chats"));
  const removePath = options.remove ?? ((path: string) => rm(path, { recursive: true, force: true }));
  let generation = 0, gatewayEpoch = 0;
  async function remove(path: string) {
    for (let retry = 0; ; retry++) {
      try { return await removePath(path); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (retry >= 5 || (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY")) throw error;
        await (options.retryWait ?? delay)(50 * (retry + 1));
      }
    }
  }
  function chatPath(id: string) {
    const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/u.test(id);
    if (!/^[a-z0-9_-]{1,128}$/u.test(id) || reserved) throw new Error("Invalid conversation ID");
    return join(root, id);
  }
  async function run(worker: Worker, chat: Chat, input: Input, directory: string, workerGeneration: number) {
    const { signal } = worker.controller;
    const runtime = join(directory, randomUUID());
    const configPath = join(runtime, "bridge-config.json"), mcpPath = join(runtime, "bridge.json");
    let bridge: Awaited<ReturnType<typeof startToolBridge>> | undefined;
    let runtimeOwned = false;
    let release: (() => void) | undefined;
    let exitFailure: unknown, releaseFailure: unknown;
    const dropRoute = () => {
      const opened = release;
      release = undefined;
      try { opened?.(); } catch (error) { releaseFailure = error; }
      return releaseFailure === undefined;
    };
    signal.addEventListener("abort", dropRoute, { once: true });
    try {
      const result = await options.fleetGateway?.countedRoute(() => (options.openRoute ?? openReviewClaudeRoute)(options.config, {
        signal, ...(options.held === undefined ? {} : { held: options.held }),
      }));
      if (result === undefined || "refusal" in result) throw refuse("claude_route_unavailable");
      release = result.release;
      signal.throwIfAborted();
      const profile = join(directory, "claude"), scratch = join(directory, "cwd");
      for (const path of [root, directory, profile, scratch]) await privateDirectory(path);
      const cwd = await realpath(scratch);
      if ((await readdir(cwd)).length !== 0) throw new Error("Claude scratch directory is not empty");
      const home = homedir();
      (options.checkPolicy ?? checkPolicy)(cwd, home, profile);
      await privateDirectory(runtime);
      runtimeOwned = true;
      const { definition, questions, conversationId } = input;
      bridge = await startToolBridge({ conversationId, workerGeneration }, { definition, questions }, () => worker.active?.bridge, options.corpus);
      const scrub = scrubber(result.env, await readFile(bridge.endpoint.tokenFile, "utf8"));
      await writeFile(configPath, JSON.stringify({ endpoint: bridge.endpoint, definition, questions }), { mode: 0o600, flag: "wx" });
      await writeFile(mcpPath, JSON.stringify({ mcpServers: { [server]: { command: process.execPath, args: [bridgeScript, configPath] } } }), { mode: 0o600, flag: "wx" });
      signal.throwIfAborted();
      const { PATH, HOME, USERPROFILE, TMPDIR, TEMP, TMP } = process.env;
      const env: NodeJS.ProcessEnv = { PATH, HOME, USERPROFILE, TMPDIR, TEMP, TMP, ...result.env, CLAUDE_CONFIG_DIR: profile };
      for (const name of Object.keys(env)) if (name.toUpperCase() === "ANTHROPIC_API_KEY") delete env[name];
      const executable = options.launcher?.executable ?? resolveReviewExecutable(directory, (PATH ?? "").split(delimiter), "claude");
      if (executable === undefined) throw new Error("Claude executable unavailable");
      const child = launchClaude({ executable, args: [...(options.launcher?.prefixArgs ?? []), ...argsFor(input, mcpPath, chat)], cwd, env, signal });
      child.stdin.on("error", () => worker.controller.abort());
      child.stderr.resume();
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      lines.on("error", () => worker.controller.abort());
      lines.on("line", (line: string) => {
        if (line.trim() === "") return;
        try { worker.active?.read(JSON.parse(line) as Frame); }
        catch (error) { worker.controller.abort(error); }
      });
      try {
        await child.started;
        signal.throwIfAborted();
        worker.ready.resolve({ send: frame => child.stdin.write(JSON.stringify(frame) + "\n"), scrub, disconnect: dropRoute });
      } finally {
        await child.exited.catch(error => { exitFailure = error; });
        lines.close();
      }
    } catch (error) {
      worker.ready.reject(error instanceof Error && error.message === "claude_route_unavailable"
        ? refuse(error.message) : new Error("Claude worker failed"));
    } finally {
      worker.controller.abort();
      worker.clearIdle?.();
      dropRoute();
      try { await bridge?.close(); }
      finally { if (runtimeOwned && exitFailure === undefined) await remove(runtime); }
    }
    const cleanupFailure = exitFailure ?? releaseFailure;
    if (cleanupFailure !== undefined) throw new Error("Claude worker cleanup failed", { cause: cleanupFailure });
  }
  function prepare(chat: Chat, input: Input, directory: string): Worker {
    const worker: Worker = newWorker();
    chat.worker = worker;
    worker.controller.signal.addEventListener("abort", () => worker.active?.finish("failed"), { once: true });
    void run(worker, chat, input, directory, ++generation).then(worker.done.resolve,
      error => worker.done.reject(new Error(error instanceof Error ? "Claude worker cleanup failed" : "Unknown worker cleanup failure")));
    void worker.done.promise.catch((error: unknown) => input.emit({ type: "error", code: "internal_error",
      message: error instanceof Error ? error.message : "Claude worker failed" }));
    return worker;
  }
  async function stopWorker(worker: Worker | undefined) {
    worker?.active?.finish("stopped");
    worker?.controller.abort();
    await worker?.done.promise;
  }
  const unavailable = () => options.fleetGateway === undefined || options.fleetGateway.gatewaysMoving() || Boolean(options.held?.());
  async function startTurn(input: Input) {
    const directory = chatPath(input.conversationId);
    if (unavailable()) throw refuse("claude_route_unavailable");
    const chat = chats.get(input.conversationId) ?? { version: input.definition.definitionVersion, sessionId: randomUUID(), resume: false, busy: false };
    if (chat.version !== input.definition.definitionVersion) throw refuse("definition_mismatch");
    if (chat.busy || chat.purge !== undefined) throw refuse("turn_in_progress");
    chats.set(input.conversationId, chat);
    chat.busy = true;
    const epoch = gatewayEpoch;
    try {
      const previous = chat.worker;
      previous?.clearIdle?.();
      if (previous?.controller.signal.aborted) {
        await previous.done.promise;
        if (chats.get(input.conversationId) !== chat || chat.purge !== undefined || epoch !== gatewayEpoch || unavailable()) {
          throw refuse("claude_route_unavailable");
        }
      }
      const worker = previous === undefined || previous.controller.signal.aborted ? prepare(chat, input, directory) : previous;
      const transport = await worker.ready.promise;
      worker.controller.signal.throwIfAborted();
      return startWorkerTurn(worker, chat, input, clock, transport);
    } catch (error) {
      chat.busy = false;
      if (error instanceof Error && error.message === "claude_route_unavailable") throw error;
      return Promise.reject(epoch !== gatewayEpoch || unavailable()
        ? refuse("claude_route_unavailable") : new Error("Claude worker failed"));
    }
  }
  const stopAll = async () => {
    gatewayEpoch++;
    await Promise.all([...chats.values()].map(chat => stopWorker(chat.worker)));
  };
  return {
    startTurn,
    stop: (id: string) => stopWorker(chats.get(id)?.worker),
    onGatewayHold: stopAll, onHostMove: stopAll,
    purge(id: string) {
      const directory = chatPath(id);
      const chat = chats.get(id) ?? { version: 0, sessionId: "", resume: false, busy: false };
      chats.set(id, chat);
      return chat.purge ??= stopWorker(chat.worker).then(() => remove(directory))
        .then(() => { chats.delete(id); }).finally(() => { delete chat.purge; });
    },
  };
}
