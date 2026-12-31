import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { APP_KEY_PREFIX, inspectEncodedPromptImage, resolveImageLimits, type APP_SURFACE_SCHEMAS } from "@cairn/contract/app-surface";
import { MAXIMUM_TIMER_DELAY_MILLISECONDS } from "@cairn/contract/config";
import { checkCheckoutStartup, resolveReviewExecutable, reviewMachinePolicy } from "@cairn/critic-harness";
import { securePrivateDirectory, startWindowsJobTool } from "@cairn/host-service";
import type { FleetGatewayFollower } from "../fleet-gateway-follower.ts";
import { openReviewClaudeRoute } from "../model-gateway/launch-route.ts";
import { createToolTurn, startToolBridge, type CorpusToolPort } from "./tool-bridge.ts";
type Definition = ReturnType<typeof APP_SURFACE_SCHEMAS.appDefinition.parse>;
type Images = ReturnType<typeof APP_SURFACE_SCHEMAS.createTurnRequest.parse>["images"];
type Event = ReturnType<typeof APP_SURFACE_SCHEMAS.event.parse>;
type Reason = Extract<Event, { type: "turn_done" }>["reason"];
type Clock = NonNullable<Parameters<typeof createToolTurn>[0]["clock"]>;
type ToolTurn = ReturnType<typeof createToolTurn>;
type Input = { conversationId: string; turnId: string; definition: Definition; questions: boolean;
  text: string; contextNote?: string | undefined; emit: (event: Event) => void };
type Options = {
  config: Parameters<typeof openReviewClaudeRoute>[0];
  fleetGateway?: Pick<FleetGatewayFollower, "countedRoute" | "gatewaysMoving"> | undefined;
  corpus: CorpusToolPort | ((conversationId: string) => CorpusToolPort); uplinkLossLeaseMs?: number; held?: () => string | undefined; chatsRoot?: string; launcher?: AppAgentLauncher;
  openRoute?: typeof openReviewClaudeRoute; checkPolicy?: typeof checkPolicy | undefined;
  scratchRoot?: string | undefined; diagnostic?: (message: string) => void; closeBridge?: (close: () => Promise<void>) => Promise<void>;
  clock?: Clock; remove?: (path: string) => Promise<void>; retryWait?: (ms: number) => Promise<void>;
};
type Launch = { executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal };
type Frame = { type?: string; subtype?: string; is_error?: boolean; response?: { subtype?: string; request_id?: string };
  message?: { content?: { type?: string; text?: string; id?: string; name?: string; tool_use_id?: string }[] } };
type ActiveTurn = { bridge: ToolTurn; read(frame: Frame): void; finish(reason: Reason): void };
type Chat = { version: number; sessionId: string; resume: boolean; busy: boolean; stops: number; worker?: Worker; purge?: Promise<void> };
type Worker = { questions: boolean; active?: ActiveTurn; clearIdle?: () => void; retryCleanup?: (() => Promise<void>) | undefined } & ReturnType<typeof newWorker>;
const server = "cairn_app";
const bridgeScript = fileURLToPath(new URL("../../dist/app-agent/tool-bridge.js", import.meta.url)), appKey = new RegExp(APP_KEY_PREFIX + "[A-Za-z0-9_-]+", "gu");
const refuse = (code: "validation_failed" | "claude_route_unavailable" | "definition_mismatch" | "turn_in_progress") => Object.assign(new Error(code), { code });
const systemClock: Clock = {
  now: Date.now, at(deadline, fire) {
    const remaining = () => Math.max(0, deadline - Date.now());
    const tick = () => { if (remaining() === 0) fire(); else timer = schedule(); };
    const schedule = () => setTimeout(tick, Math.min(remaining(), MAXIMUM_TIMER_DELAY_MILLISECONDS)).unref();
    let timer = schedule(); return () => clearTimeout(timer);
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
  const started = Promise.withResolvers<void>(), exited = Promise.withResolvers<void>();
  const stop = () => {
    try { if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") exited.reject(error); }
  };
  child.once("spawn", () => started.resolve());
  child.once("error", error => started.reject(error));
  child.once("exit", () => { if (!signal.aborted) stop(); });
  child.once("close", () => { signal.removeEventListener("abort", stop); exited.resolve(); });
  if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, started: started.promise, exited: exited.promise };
}
export type AppAgentLauncher = { kind: "claude"; executable: string; prefixArgs?: string[] };
function newWorker() { return { controller: new AbortController(),
  ready: Promise.withResolvers<{ send: (frame: object) => void; scrub: (text: string) => string }>(), done: Promise.resolve() }; }
function checkPolicy(cwd: string, home: string, profile: string) {
  if (reviewMachinePolicy("claude", home, profile) !== "allowed") throw new Error("Claude machine policy refused");
  checkCheckoutStartup(cwd, home);
}
function isPrivateDirectory(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false }); if (info === undefined) return false; const insecure = process.platform !== "win32" && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0);
  if (!info.isDirectory() || insecure) throw new Error("App agent directory is not private"); return true;
}
async function privateDirectory(path: string) { await securePrivateDirectory(path); if (!isPrivateDirectory(path)) throw new Error("App agent directory disappeared"); }
function argsFor(input: Input, mcpPath: string, chat: Chat) {
  const { definition } = input, tools = definition.tools.map(tool => tool.name);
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
    .filter(Boolean).sort((left, right) => right.length - left.length).map(value => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  const pattern = new RegExp([appKey.source, ...secrets].join("|"), "gu");
  return (text: string) => {
    // Decode for matching only. Offsets preserve unrelated escapes in the original output.
    let decoded = text, offsets = Array.from({ length: text.length + 1 }, (_unused, offset) => offset);
    const spans: [number, number][] = [];
    for (let pass = 0; pass <= 8; pass++) {
      for (const match of decoded.matchAll(pattern)) spans.push([offsets[match.index]!, offsets[match.index + match[0].length]!]);
      if (pass === 8) break;
      const next: number[] = []; let cursor = 0;
      const value = decoded.replace(/\\(?:u([0-9a-f]{4})|["\\/])/giu, (escape: string, hex: string | undefined, offset: number) => {
        for (; cursor <= offset; cursor++) next.push(offsets[cursor]!);
        cursor = offset + escape.length;
        return hex === undefined ? escape.slice(1) : String.fromCharCode(Number.parseInt(hex, 16));
      });
      if (value === decoded) break;
      offsets = next.concat(offsets.slice(cursor)); decoded = value;
    }
    let clean = "", cursor = 0;
    for (const [start, end] of spans.sort(([left], [right]) => left - right)) {
      if (start >= cursor) clean += text.slice(cursor, start) + "[redacted]";
      cursor = Math.max(cursor, end);
    }
    return clean + text.slice(cursor);
  };
}
function scrubJson(value: unknown, scrub: (text: string) => string): unknown {
  if (typeof value === "string") return scrub(value); if (Array.isArray(value)) return value.map(item => scrubJson(item, scrub));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrub(key), scrubJson(item, scrub)]));
}
function validateImages(images: Images, definition: Definition) {
  if (images === undefined) return;
  if (definition.images === undefined) throw refuse("validation_failed");
  const limits = resolveImageLimits(definition.images, definition.limits.maxBodyBytes);
  if (images.length === 0 || images.length > Math.min(limits.maxCount, limits.maxImagesPerConversation)) {
    throw refuse("validation_failed");
  }
  for (const { mediaType, data } of images) {
    const image = inspectEncodedPromptImage(data, limits.maxBytes);
    if (!image.ok || mediaType !== `image/${image.imageType}` || !limits.mediaTypes.includes(mediaType)) {
      throw refuse("validation_failed");
    }
  }
}

// Only the stdin write needs the photos. The worker and its callbacks can outlive this turn.
function sendUserMessage(send: (frame: object) => void, input: Input, images: Images) {
  const context = input.contextNote?.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const text = context === undefined ? input.text : `<app_context_data>\n${context}\n</app_context_data>\n${input.text}`;
  const content = images === undefined ? text : [
    ...images.map(({ mediaType, data }) => ({ type: "image", source: { type: "base64", media_type: mediaType, data } })),
    ...(text.trim() ? [{ type: "text", text }] : []),
  ];
  send({ type: "user", parent_tool_use_id: null, message: { role: "user", content } });
}
function startWorkerTurn(worker: Worker, chat: Chat, input: Input, clock: Clock, { send, scrub }: Awaited<Worker["ready"]["promise"]>) {
  const { turnId, definition: { limits } } = input;
  const emit = (event: Event) => { try { input.emit(event); } catch (error) { worker.controller.abort(error); } };
  const turnDeadlineAt = clock.now() + limits.turnTimeoutMs, completed = Promise.withResolvers<Reason>(); let toolUses: { id: string; name: string }[] = [];
  const callbacks = new Map<string, { name: string; toolId?: string }>();
  let ending: { callId: string; interruptId: string; sent: boolean; acknowledged: boolean; resulted: boolean } | undefined, output = "";
  function matchTools() {
    for (const callback of callbacks.values()) {
      if (callback.toolId !== undefined) continue;
      const index = toolUses.findIndex(use => use.name === `mcp__${server}__${callback.name}`);
      if (index >= 0) callback.toolId = toolUses.splice(index, 1)[0]!.id;
    }
  }
  const bridge = createToolTurn({ turnId, turnDeadlineAt, toolTimeoutMs: limits.turnTimeoutMs,
    questionTimeoutMs: limits.questionTimeoutMs, maxToolCalls: limits.maxToolCalls, clock, emit(event) {
      const ids = event.type === "tool_call" ? [event.name] : event.options.map(option => option.id);
      if (ids.some(id => scrub(id) !== id)) throw new Error("Sensitive tool or option identifier");
      if (event.type === "tool_call") { callbacks.set(event.callId, { name: event.name }); matchTools(); }
      emit(scrubJson(event, scrub) as Event);
    },
  });
  const clearDeadline = clock.at(turnDeadlineAt, () => {
    try { emit({ type: "error", turnId, code: "turn_timeout", message: "Claude turn timed out" }); }
    finally { worker.controller.abort(); }
  });
  function finish(reason: Reason) {
    if (worker.active?.bridge !== bridge) return;
    delete worker.active; bridge.stop(); clearDeadline();
    if (reason === "completed" || reason === "tool_ended_turn") chat.resume = true;
    if (!worker.controller.signal.aborted && reason !== "stopped") worker.clearIdle = clock.at(clock.now() + limits.idleStopMs, () => worker.controller.abort());
    if (worker === chat.worker) chat.busy = false; completed.resolve(reason);
    if (output !== "") emit({ type: "text_delta", turnId, delta: scrub(output) });
    emit({ type: "turn_done", turnId, reason });
  }
  function readEnding(frame: Frame, interrupt: NonNullable<typeof ending>, resultIds: (string | undefined)[]) {
    const toolId = callbacks.get(interrupt.callId)?.toolId;
    if (!interrupt.sent && toolId !== undefined && resultIds.includes(toolId)) {
      interrupt.sent = true;
      send({ type: "control_request", request_id: interrupt.interruptId, request: { subtype: "interrupt" } });
    }
    if (frame.type === "control_response" && frame.response?.request_id === interrupt.interruptId) {
      interrupt.acknowledged = frame.response.subtype === "success";
      if (!interrupt.acknowledged) worker.controller.abort();
    }
    if (frame.type === "result") { if (frame.subtype !== "error_during_execution") worker.controller.abort(); else interrupt.resulted = true; }
    if (interrupt.acknowledged && interrupt.resulted) finish("tool_ended_turn");
  }
  worker.active = { bridge, finish, read(frame) {
    const content = frame.message?.content;
    if (frame.type === "assistant" && Array.isArray(content)) {
      for (const block of content) {
        if (ending === undefined && block.type === "text" && typeof block.text === "string") output += block.text;
        if (block.type === "tool_use" && typeof block.name === "string" && typeof block.id === "string") toolUses.push({ id: block.id, name: block.name });
      }
      matchTools();
    }
    const resultIds = frame.type === "user" && Array.isArray(content)
      ? content.filter(block => block.type === "tool_result").map(block => block.tool_use_id) : [];
    toolUses = toolUses.filter(use => !resultIds.includes(use.id));
    if (ending !== undefined) readEnding(frame, ending, resultIds);
    else if (frame.type === "result") finish(frame.subtype === "success" && frame.is_error === false ? "completed" : "failed");
  } };
  return {
    completed: completed.promise,
    submitQuestionAnswer: (questionId: string, payload: Parameters<ToolTurn["submitQuestionAnswer"]>[1]) =>
      bridge.submitQuestionAnswer(questionId, payload),
    submitToolResult(callId: string, payload: Parameters<ToolTurn["submitToolResult"]>[1]) {
      const result = bridge.submitToolResult(callId, payload);
      if ("accepted" in result && "endedTurn" in result && result.endedTurn && !("idempotent" in result)) {
        ending = { callId, interruptId: randomUUID(), sent: false, acknowledged: false, resulted: false }; }
      return result;
    },
  };
}
export function createAppAgentSupervisor(options: Options) {
  const clock = options.clock ?? systemClock, chats = new Map<string, Chat>();
  const root = resolve(options.chatsRoot ?? join(options.config.paths.stateRoot, "app-agent-chats"));
  const scratchRoot = resolve(options.scratchRoot ?? join(tmpdir(), "cairn-app-cwd-" + createHash("sha256").update(root).digest("hex")));
  const removePath = options.remove ?? ((path: string) => rm(path, { recursive: true, force: true })); let generation = 0, gatewayEpoch = 0;
  async function remove(path: string) {
    for (let retry = 0; ; retry++) {
      try { return await removePath(path); } catch (error) {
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
    const { signal } = worker.controller, runtime = join(directory, randomUUID());
    const configPath = join(runtime, "bridge-config.json"), mcpPath = join(runtime, "bridge.json"); let bridge: Awaited<ReturnType<typeof startToolBridge>> | undefined, release: (() => void) | undefined;
    let runtimeOwned = false, tokenDir: string | undefined, exitFailure: unknown, releaseFailure: unknown;
    const dropRoute = () => {
      try { release?.(); release = undefined; releaseFailure = undefined; } catch (error) { releaseFailure = error; } };
    signal.addEventListener("abort", dropRoute, { once: true });
    try {
      const result = await options.fleetGateway?.countedRoute(() => (options.openRoute ?? openReviewClaudeRoute)(options.config, {
        signal, ...(options.held === undefined ? {} : { held: options.held }) }));
      if (result === undefined || "refusal" in result) throw refuse("claude_route_unavailable");
      release = result.release; signal.throwIfAborted();
      const scratch = join(scratchRoot, input.conversationId);
      for (const path of [root, directory, scratchRoot, scratch]) await privateDirectory(path);
      const cwd = await realpath(scratch); if ((await readdir(cwd)).length !== 0) throw new Error("Claude scratch directory is not empty");
      (options.checkPolicy ?? checkPolicy)(cwd, homedir(), directory);
      await privateDirectory(runtime); runtimeOwned = true;
      bridge = await startToolBridge({ conversationId: input.conversationId, workerGeneration }, input, () => worker.active?.bridge,
        typeof options.corpus === "function" ? options.corpus(input.conversationId) : options.corpus);
      const scrub = scrubber(result.env, await readFile(bridge.endpoint.tokenFile, "utf8"));
      await writeFile(configPath, JSON.stringify({ endpoint: bridge.endpoint, definition: input.definition, questions: input.questions }), { mode: 0o600, flag: "wx" });
      await writeFile(mcpPath, JSON.stringify({ mcpServers: { [server]: { command: process.execPath, args: [bridgeScript, configPath] } } }), { mode: 0o600, flag: "wx" });
      signal.throwIfAborted();
      const { PATH, HOME, USERPROFILE, TMPDIR, TEMP, TMP } = process.env, env: NodeJS.ProcessEnv = { PATH, HOME, USERPROFILE, TMPDIR, TEMP, TMP, ...result.env, CLAUDE_CONFIG_DIR: directory,
        CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
      if (process.platform === "win32") {
        const { SystemRoot, SYSTEMROOT, SystemDrive, WINDIR } = process.env; Object.assign(env, { SystemRoot: SystemRoot ?? SYSTEMROOT, SystemDrive, WINDIR, NoDefaultCurrentDirectoryInExePath: "1" });
      }
      for (const name of Object.keys(env)) if (name.toUpperCase() === "ANTHROPIC_API_KEY") delete env[name];
      const executable = options.launcher?.executable ?? resolveReviewExecutable(directory, (PATH ?? "").split(delimiter), "claude");
      if (executable === undefined) throw new Error("Claude executable unavailable");
      const child = launchClaude({ executable, args: [...(options.launcher?.prefixArgs ?? []), ...argsFor(input, mcpPath, chat)], cwd, env, signal });
      child.stdin.on("error", () => worker.controller.abort()); child.stderr.resume();
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity }); lines.on("error", () => worker.controller.abort());
      lines.on("line", (line: string) => {
        try { if (line.trim() !== "") worker.active?.read(JSON.parse(line) as Frame); } catch (error) { worker.controller.abort(error); }
      });
      try {
        await child.started; signal.throwIfAborted();
        worker.ready.resolve({ send: frame => child.stdin.write(JSON.stringify(frame) + "\n"), scrub });
      } finally {
        await child.exited.catch(error => { exitFailure = error; }); lines.close();
      }
    } catch (error) {
      worker.ready.reject(error instanceof Error && error.message === "claude_route_unavailable"
        ? refuse(error.message) : new Error("Claude worker failed"));
    } finally {
      worker.controller.abort(); worker.clearIdle?.();
      const cleanup = async () => {
        dropRoute(); const closing = bridge; bridge = undefined;
        try { if (closing) await (options.closeBridge ?? (close => close()))(() => closing.close()); }
        catch (error) { tokenDir = closing && dirname(closing.endpoint.tokenFile); throw error; }
        finally { if (runtimeOwned && exitFailure === undefined) await remove(runtime); }
        if (tokenDir !== undefined) { await remove(tokenDir); tokenDir = undefined; }
        if (releaseFailure !== undefined) throw new Error("Claude route release failed", { cause: releaseFailure });
      };
      if (exitFailure === undefined) worker.retryCleanup = cleanup; await cleanup();
    }
    if (exitFailure !== undefined) throw new Error("Claude process exit unproven", { cause: exitFailure });
  }
  function prepare(chat: Chat, input: Input, directory: string): Worker {
    if (!chat.resume) chat.sessionId = randomUUID();
    const worker: Worker = { ...newWorker(), questions: input.questions }; chat.worker = worker;
    worker.controller.signal.addEventListener("abort", () => worker.active?.finish("failed"), { once: true });
    worker.done = run(worker, chat, input, directory, ++generation).catch(async error => {
      try { options.diagnostic?.("Claude worker cleanup failed"); } finally { await cleanupError(error); }
    });
    void worker.done.catch(error => worker.controller.abort(error)); return worker;
  }
  const cleanupError = (error: unknown) => Promise.reject<void>(new Error(error instanceof Error ? "Claude worker cleanup failed" : "Unknown worker cleanup failure"));
  async function drain(worker: Worker | undefined) {
    if (worker === undefined) return; const pending = worker.done;
    try { await pending; } catch (error) {
      if (worker.retryCleanup === undefined) throw error;
      if (pending === worker.done) worker.done = worker.retryCleanup().catch(cleanupError);
      await worker.done;
    }
  }
  async function stopWorker(worker: Worker | undefined) {
    try { worker?.active?.finish("stopped"); }
    finally { worker?.controller.abort(); await drain(worker); }
  }
  const unavailable = () => options.fleetGateway === undefined || options.fleetGateway.gatewaysMoving() || Boolean(options.held?.());
  async function startTurn(input: Input, images?: Images) {
    validateImages(images, input.definition);
    const directory = chatPath(input.conversationId); if (unavailable()) throw refuse("claude_route_unavailable");
    const chat = chats.get(input.conversationId) ?? { version: input.definition.definitionVersion, sessionId: "", resume: false, busy: false, stops: 0 };
    if (chat.purge !== undefined || chat.busy) throw refuse("turn_in_progress");
    if (chat.version !== input.definition.definitionVersion) throw refuse("definition_mismatch");
    chats.set(input.conversationId, chat); chat.busy = true; const epoch = gatewayEpoch, stops = chat.stops;
    try {
      const previous = chat.worker; previous?.clearIdle?.();
      if (previous !== undefined && previous.questions !== input.questions) previous.controller.abort();
      if (previous?.controller.signal.aborted) {
        await drain(previous); if (chat.stops !== stops) throw new Error("Claude start stopped");
        if (chats.get(input.conversationId) !== chat || chat.purge !== undefined || epoch !== gatewayEpoch || unavailable()) throw refuse("claude_route_unavailable");
      }
      const worker = previous === undefined || previous.controller.signal.aborted ? prepare(chat, input, directory) : previous;
      const transport = await worker.ready.promise; worker.controller.signal.throwIfAborted();
      const turn = startWorkerTurn(worker, chat, input, clock, transport);
      sendUserMessage(transport.send, input, images);
      return turn;
    } catch (error) {
      chat.busy = false;
      if (error instanceof Error && error.message === "claude_route_unavailable") throw error;
      return Promise.reject(epoch !== gatewayEpoch || unavailable()
        ? refuse("claude_route_unavailable") : new Error("Claude worker failed"));
    }
  }
  const stopAll = () => { gatewayEpoch++; return Promise.all([...chats.values()].map(chat => stopWorker(chat.worker))); };
  let retireUplink: (() => void) | undefined;
  return {
    uplinkLost(conversations: readonly string[]) {
      if (retireUplink !== undefined || conversations.length === 0) return;
      const busy = conversations.map(id => chats.get(id)).filter(chat => chat?.busy);
      const retire = () => { cancel(); retireUplink = undefined; for (const chat of busy) if (chat !== undefined) { chat.stops++; chat.worker?.controller.abort(); } };
      const cancel = clock.at(clock.now() + (options.uplinkLossLeaseMs ?? 5_000), retire);
      retireUplink = retire;
    },
    uplinkRestored() { retireUplink?.(); },
    startTurn, onGatewayHold: stopAll, onHostMove: stopAll,
    stop(id: string) { const chat = chats.get(id); if (chat !== undefined) chat.stops++; return stopWorker(chat?.worker); },
    async purge(id: string) {
      chatPath(id); const chat = chats.get(id) ?? { version: 0, sessionId: "", resume: false, busy: false, stops: 0 }; chats.set(id, chat);
      return chat.purge ??= Promise.resolve().then(async () => {
        await stopWorker(chat.worker);
        const removals = await Promise.allSettled([root, scratchRoot].map(async parent => {
          if (isPrivateDirectory(parent)) await remove(join(parent, id)); }));
        const failures = removals.flatMap(result => result.status === "rejected" ? [result.reason as unknown] : []);
        if (failures.length) throw new AggregateError(failures, "App agent purge failed"); chats.delete(id);
      }).finally(() => { delete chat.purge; });
    },
  };
}
