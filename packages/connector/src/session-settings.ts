import { agentKindAcceptsEffort, type AgentEffortLevel } from "@cairn/contract";
import type { SessionSettings } from "./agent-identities.ts";
import { codexRolloutPath } from "./live-permission-mode.ts";
import type { CodexAppServerClient } from "./transcript/codex/app-server.ts";
import { readClaudeSessionBackwards } from "./transcript/claude/file-reader.ts";
import { JsonlFileReaderError, openRegularJsonlFile, readJsonlBackwards, type JsonlBackwardCursor,
  type ReadJsonlBackwardsResult } from "./transcript/jsonl-file-reader.ts";

export type SessionSettingsTarget = Readonly<{
  kind: "claude" | "codex";
  sessionId: string;
  /** Claude only: the recorded launch's start, before which a change is already in the saved values. */
  sinceMs?: number | undefined;
  signal?: AbortSignal;
}>;

export type SessionSettingsReader = (target: SessionSettingsTarget) => Promise<SessionSettings>;

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const COMMAND = /^<command-name>\/(model|effort)<\/command-name>[\s\S]*?<command-args>([\s\S]*?)<\/command-args>/u;
const OUTPUT = "<local-command-stdout>";
const SUCCESS = {
  model: /^<local-command-stdout>Set model to /u,
  effort: /^<local-command-stdout>(?:Set effort level to (\w+)|(?:Effort set|Effort level set) to (auto))/u,
} as const;

/** Reads newest first; `take` returns true once nothing older can matter. */
async function scanBackwards(read: (cursor?: JsonlBackwardCursor) => Promise<ReadJsonlBackwardsResult>,
  signal: AbortSignal | undefined, take: (record: Record<string, unknown>) => boolean): Promise<void> {
  let cursor: JsonlBackwardCursor | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const page = await read(cursor);
    for (const { raw } of page.records) {
      let record: Record<string, unknown> | undefined;
      try { record = object(JSON.parse(raw)); }
      catch (error: unknown) {
        if (error instanceof SyntaxError) continue;
        throw error;
      }
      if (record !== undefined && take(record)) return;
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

/** Read newest first, so the first record from before the launch ends the search. */
function olderThan(record: Readonly<Record<string, unknown>>, sinceMs: number | undefined): boolean {
  return sinceMs !== undefined && typeof record.timestamp === "string" && Date.parse(record.timestamp) < sinceMs;
}

async function claudeSettings(claudeHome: string, { sessionId, sinceMs, signal }: SessionSettingsTarget): Promise<SessionSettings> {
  let found: Change = {};
  const settled = new Set<"model" | "effort">();
  let laterModel: string | undefined;
  const outputs = new Map<string, string>();
  await scanBackwards(async cursor => await readClaudeSessionBackwards({ claudeHome, sessionId, ...(cursor === undefined ? {} : { cursor }) }),
    signal, record => {
      if (olderThan(record, sinceMs)) return true;
      if (record.isSidechain === true) return false;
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
      const success = SUCCESS[name].exec(outputs.get(record.uuid) ?? "");
      if (success === null || settled.has(name)) return false;
      settled.add(name);
      found = { ...found, ...commandChange(name, command[2]!.trim(), success[1] ?? success[2], laterModel) };
      return settled.size === 2;
    });
  return found;
}

async function codexSettings(server: CodexAppServerClient, codexHome: string,
  { sessionId, sinceMs, signal }: SessionSettingsTarget): Promise<SessionSettings> {
  const path = await codexRolloutPath(server, codexHome, sessionId, signal);
  if (path === undefined) return {};
  const makeError = (code: ConstructorParameters<typeof JsonlFileReaderError>[0], message: string) => new JsonlFileReaderError(code, message);
  let found: SessionSettings = {};
  await scanBackwards(async cursor => await readJsonlBackwards({ label: "Codex", homePath: codexHome, sessionId,
    ...(cursor === undefined ? {} : { cursor }), makeError,
    openSessionFile: async fileSystem => await openRegularJsonlFile(path, fileSystem, "Codex", makeError) }),
  signal, record => {
    if (olderThan(record, sinceMs)) return true;
    const payload = object(record.payload);
    const settings = record.type === "turn_context" ? payload
      : record.type === "event_msg" && payload?.type === "thread_settings_applied" ? object(payload.thread_settings) : undefined;
    if (settings === undefined) return false;
    const effort = record.type === "turn_context" ? settings.effort : settings.reasoning_effort;
    found = { ...(typeof settings.model === "string" ? { model: settings.model } : {}),
      ...(typeof effort === "string" && agentKindAcceptsEffort("codex", effort) ? { effort: effort as AgentEffortLevel } : {}) };
    return true;
  });
  return found;
}

/** The longest a read with no action deadline of its own may take. */
export const SESSION_READ_LIMIT_MS = 5_000;

/** A read that outlives its signal is left behind, so nothing waits on it. */
export async function readSessionSettingsWithin(reader: SessionSettingsReader, target: SessionSettingsTarget,
  signal: AbortSignal): Promise<SessionSettings> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const abort = (): void => aborted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([reader({ ...target, signal }), aborted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function createSessionSettingsReader(options: Readonly<{
  claudeHome: string;
  codexHome: string;
  codexServer: CodexAppServerClient | undefined;
}>): SessionSettingsReader {
  return async target => target.kind === "claude" ? await claudeSettings(options.claudeHome, target)
    : options.codexServer === undefined ? {} : await codexSettings(options.codexServer, options.codexHome, target);
}
