import { agentKindAcceptsEffort, isCodexSpeed, unpaidModel, type AgentEffortLevel } from "@cairn/contract";
import type { SessionSettings } from "./agent-identities.ts";
import { museLaunchFold, resolveMuseHome, sessionFilePath } from "./muse-session-launch.ts";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { CodexAppServerClient } from "./transcript/codex/app-server.ts";
import { readClaudeSessionBackwards } from "./transcript/claude/file-reader.ts";
import { JsonlFileReaderError, openRegularJsonlFile, readJsonlBackwards, type JsonlBackwardCursor,
  type ReadJsonlBackwardsResult } from "./transcript/jsonl-file-reader.ts";

export type SessionSettingsTarget = Readonly<{
  kind: "claude" | "codex" | "muse";
  sessionId: string;
  /** The current launch's start; a change older than it is already in the launch's values. */
  sinceMs?: number | undefined;
  signal?: AbortSignal;
  /** Called with everything found so far; newest first, so a part of the read is already right. */
  onFound?: (found: SessionSettings) => void;
  /** The newest model change names no model: picked in the picker, with no reply since. */
  onUnnamedModel?: () => void;
}>;

export type SessionSettingsReader = (target: SessionSettingsTarget) => Promise<SessionSettings>;

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const COMMAND = /^<command-name>\/(model|effort)<\/command-name>[\s\S]*?<command-args>([\s\S]*?)<\/command-args>/u;
const OUTPUT = "<local-command-stdout>";
export const SUCCESS = {
  model: /^<local-command-stdout>Set model to /u,
  effort: /^<local-command-stdout>(?:Set effort level to (\w+)|(?:Effort set|Effort level set) to (auto))/u,
  /** The effort chosen with the arrows inside the `/model` picker. */
  modelEffort: / with `(\w+)` effort/u,
} as const;

/** Reads newest first; `take` returns true once nothing older can matter. */
async function scanBackwards(read: (cursor?: JsonlBackwardCursor) => Promise<ReadJsonlBackwardsResult>,
  signal: AbortSignal | undefined, take: (record: Record<string, unknown> | undefined) => boolean,
  options?: Readonly<{ rejectHeld?: boolean }>): Promise<void> {
  let cursor: JsonlBackwardCursor | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const page = await read(cursor);
    if (options?.rejectHeld === true && cursor === undefined && page.heldBytes > 0) {
      take(undefined);
      return;
    }
    for (const { raw } of page.records) {
      let record: Record<string, unknown> | undefined;
      try { record = object(JSON.parse(raw)); }
      catch (error: unknown) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      if (take(record)) return;
    }
    if (page.reachedStart) return;
    cursor = page.beforeCursor;
  }
}

type Change = { model?: string; effort?: AgentEffortLevel | "auto" };

/** One successful command's value; empty when it names nothing a resume can be launched with. */
function commandChange(name: "model" | "effort", argument: string, named: string | undefined, laterModel: string | undefined): Change {
  if (name === "model") {
    const model = argument === "" ? laterModel : argument;
    return model === undefined ? {} : { model };
  }
  const level = argument === "" ? named : argument;
  if (level === undefined || (level !== "auto" && !agentKindAcceptsEffort("claude", level))) return {};
  return { effort: level as AgentEffortLevel | "auto" };
}

/** A resumed session holds older records after newer ones, so one is skipped and the search goes on. */
function olderThan(record: Readonly<Record<string, unknown>>, sinceMs: number | undefined): boolean {
  return sinceMs !== undefined && typeof record.timestamp === "string" && Date.parse(record.timestamp) < sinceMs;
}

async function claudeSettings(claudeHome: string,
  { sessionId, sinceMs, signal, onFound, onUnnamedModel }: SessionSettingsTarget): Promise<SessionSettings> {
  let found: Change = {};
  const settled = new Set<"model" | "effort">();
  let laterModel: string | undefined;
  const outputs = new Map<string, string>();
  await scanBackwards(async cursor => await readClaudeSessionBackwards({ claudeHome, sessionId, ...(cursor === undefined ? {} : { cursor }) }),
    signal, record => {
      if (record === undefined || olderThan(record, sinceMs) || record.isSidechain === true) return false;
      const message = object(record.message);
      if (record.type === "assistant") {
        if (typeof message?.model === "string" && message.model !== "<synthetic>") laterModel = message.model;
        return false;
      }
      const content = message?.content ?? record.content;
      if (typeof content !== "string") return false;
      if (content.startsWith(OUTPUT)) {
        if (typeof record.parentUuid === "string") outputs.set(record.parentUuid, content);
        return false;
      }
      const command = COMMAND.exec(content);
      if (command === null || typeof record.uuid !== "string") return false;
      const name = command[1] as "model" | "effort";
      const output = outputs.get(record.uuid) ?? "";
      const success = SUCCESS[name].exec(output);
      if (success === null) return false;
      const picked = name === "model" ? SUCCESS.modelEffort.exec(output)?.[1] : undefined;
      for (const [setting, argument, named] of [[name, command[2]!.trim(), success[1] ?? success[2]],
        ...(picked === undefined ? [] : [["effort", "", picked] as const])] as const) {
        if (settled.has(setting)) continue;
        settled.add(setting);
        const change = commandChange(setting, argument, named, laterModel);
        if (setting === "model" && change.model === undefined) onUnnamedModel?.();
        found = { ...found, ...change };
      }
      onFound?.(found);
      return settled.size === 2;
    });
  return found;
}

/** The thread's rollout file, only when it is this session's own file inside the Codex sessions folder. */
export async function codexRolloutPath(server: CodexAppServerClient, codexHome: string, sessionId: string,
  signal?: AbortSignal): Promise<string | undefined> {
  const deadline = performance.now() + 5_000;
  const limit = AbortSignal.timeout(5_000);
  const reply = object(await server.call({
    method: "thread/read",
    params: { threadId: sessionId, includeTurns: false },
    remainingMs: () => Math.max(0, deadline - performance.now()),
    signal: signal === undefined ? limit : AbortSignal.any([signal, limit]),
  }));
  const thread = object(reply?.thread);
  if (thread?.id !== sessionId || typeof thread.path !== "string") return undefined;
  const root = await realpath(join(codexHome, "sessions"));
  const path = await realpath(thread.path);
  const within = relative(root, path);
  if (isAbsolute(within) || within === ".." || within.startsWith(`..${sep}`) || !path.endsWith(`-${sessionId}.jsonl`)) return undefined;
  return path;
}
async function codexSettings(server: CodexAppServerClient, codexHome: string,
  target: SessionSettingsTarget): Promise<SessionSettings> {
  const path = await codexRolloutPath(server, codexHome, target.sessionId, target.signal);
  if (path === undefined) return {};
  const { model, ...found } = await codexRolloutSettings(path, codexHome, { ...target, readSpeed: true });
  return model === undefined ? found : { ...found, model: unpaidModel(model) };
}

/** What the session's file last says it ran on; a paid model keeps its prefix here. */
export async function codexRolloutSettings(path: string, codexHome: string,
  { sessionId, sinceMs, signal, onFound, readSpeed }: Pick<SessionSettingsTarget, "sessionId" | "sinceMs" | "signal" | "onFound">
    & Readonly<{ readSpeed?: true }>): Promise<SessionSettings> {
  let found: SessionSettings | undefined;
  let speed: Pick<SessionSettings, "codexSpeed"> | undefined = readSpeed === true ? undefined : {};
  await scanCodexRollout(path, codexHome, sessionId, signal, record => {
    if (record === undefined || olderThan(record, sinceMs)) return false;
    const payload = object(record.payload);
    const committed = record.type === "event_msg" && payload?.type === "thread_settings_applied";
    const settings = record.type === "turn_context" ? payload
      : committed ? object(payload.thread_settings) : undefined;
    if (committed && speed === undefined) speed = settings?.model_provider_id === "openai"
      && typeof record.timestamp === "string" && Number.isFinite(Date.parse(record.timestamp)) && isCodexSpeed(settings.service_tier)
      ? { codexSpeed: settings.service_tier } : {};
    if (settings === undefined) return false;
    const effort = record.type === "turn_context" ? settings.effort : settings.reasoning_effort;
    found ??= { ...(typeof settings.model === "string" ? { model: settings.model } : {}),
      ...(typeof effort === "string" && agentKindAcceptsEffort("codex", effort) ? { effort: effort as AgentEffortLevel } : {}) };
    const values = { ...found, ...speed };
    const model = values.model;
    onFound?.(model === undefined ? values : { ...values, model: unpaidModel(model) });
    return speed !== undefined;
  });
  return { ...found, ...speed };
}

export async function scanCodexRollout(path: string, codexHome: string, sessionId: string, signal: AbortSignal | undefined,
  take: (record: Record<string, unknown> | undefined) => boolean, options?: Readonly<{ rejectHeld?: boolean }>): Promise<void> {
  const makeError = (code: ConstructorParameters<typeof JsonlFileReaderError>[0], message: string) => new JsonlFileReaderError(code, message);
  await scanBackwards(async cursor => await readJsonlBackwards({ label: "Codex", homePath: codexHome, sessionId,
    ...(cursor === undefined ? {} : { cursor }), makeError,
    openSessionFile: async fileSystem => await openRegularJsonlFile(path, fileSystem, "Codex", makeError) }), signal, take, options);
}

/** Muse's session file, read back as far as this launch; an effort no launch can carry reads as `auto`. */
async function museSettings(museHome: string, { sessionId, sinceMs, signal, onFound }: SessionSettingsTarget): Promise<SessionSettings> {
  const path = await sessionFilePath({ sessionId }, museHome);
  if (path === undefined) throw new Error("No muse session file for this session");
  const makeError = (code: ConstructorParameters<typeof JsonlFileReaderError>[0], message: string) => new JsonlFileReaderError(code, message);
  const fold = museLaunchFold(sinceMs);
  const found = (): SessionSettings => {
    const { effortUnnamed, ...named } = fold.launch();
    return effortUnnamed === true ? { ...named, effort: "auto" } : named;
  };
  await scanBackwards(async cursor => await readJsonlBackwards({ label: "Muse", homePath: museHome, sessionId,
    ...(cursor === undefined ? {} : { cursor }), makeError,
    openSessionFile: async fileSystem => await openRegularJsonlFile(path, fileSystem, "Muse", makeError) }),
  signal, record => {
    if (record === undefined) return false;
    const done = fold.take(record);
    onFound?.(found());
    return done;
  });
  return found();
}

/** The longest a read with no action deadline of its own may take. */
export const SESSION_READ_LIMIT_MS = 5_000;

/** A read that outlives its signal is left behind; what it had found by then is returned and reported. */
export async function readSessionSettingsWithin(reader: SessionSettingsReader, target: SessionSettingsTarget,
  signal: AbortSignal, onCutOff: (reason: unknown) => void): Promise<SessionSettings> {
  signal.throwIfAborted();
  let partial: SessionSettings = {};
  const aborted = Promise.withResolvers<never>();
  const abort = (): void => aborted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([reader({ ...target, signal, onFound: found => { partial = found; } }), aborted.promise]);
  } catch (error: unknown) {
    if (!signal.aborted || Object.keys(partial).length === 0) throw error;
    onCutOff(error);
    return partial;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function createSessionSettingsReader(options: Readonly<{
  claudeHome: string;
  codexHome: string;
  codexServer: CodexAppServerClient | undefined;
  museHome?: string;
}>): SessionSettingsReader {
  const museHome = options.museHome ?? resolveMuseHome();
  return async target => target.kind === "claude" ? await claudeSettings(options.claudeHome, target)
    : target.kind === "muse" ? await museSettings(museHome, target)
    : options.codexServer === undefined ? {} : await codexSettings(options.codexServer, options.codexHome, target);
}
