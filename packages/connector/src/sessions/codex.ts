import { realpath } from "node:fs/promises";
import { withoutSenderLine } from "@cairn/contract";
import { codexSkillPrompt } from "../slash-commands.ts";
import { CodexAppServerError, type CodexAppServerClient } from "../transcript/codex/app-server.ts";
import { matchesAnyAlias, samePath } from "./aliases.ts";
import {
  SESSION_LIST_LIMIT,
  CodexSessionElsewhere, SessionListRefusal,
  sessionTitle,
  type SessionListEntry,
  type SessionListResult,
} from "./types.ts";

/** Counting pages after the first; past them the count stops and the list says it is incomplete. */
const CODEX_COUNT_PAGE_SIZE = 200;
const CODEX_COUNT_MAX_PAGES = 5;
const CODEX_FALLBACK_TITLE = "Codex conversation";

export type ListCodexSessionsOptions = Readonly<{
  server: CodexAppServerClient;
  aliases: readonly string[];
  signal: AbortSignal;
  remainingMs: () => number;
  codexSkills?: ((cwd: string | undefined) => Promise<readonly string[]> | readonly string[]) | undefined;
}>;

type ThreadPage = Readonly<{ threads: readonly unknown[]; nextCursor: string | null }>;

function asObject(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function threadPage(reply: unknown): ThreadPage {
  const page = asObject(reply);
  const threads = page?.data;
  const nextCursor = page?.nextCursor;
  if (!Array.isArray(threads) || (nextCursor !== null && typeof nextCursor !== "string")) {
    throw new SessionListRefusal("Codex conversations could not be read");
  }
  return { threads, nextCursor };
}

function entryOf(thread: unknown, skills: readonly string[]): SessionListEntry | undefined {
  const record = asObject(thread);
  const id = record?.id;
  const updatedAt = record?.updatedAt;
  if (typeof id !== "string" || id.length === 0 || typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) {
    return undefined;
  }
  const named = typeof record?.name === "string" ? sessionTitle(record.name) : undefined;
  const preview = typeof record?.preview === "string"
    ? sessionTitle(codexSkillPrompt(withoutSenderLine(record.preview), skills, "display"))
    : undefined;
  return {
    sessionId: id,
    title: named ?? preview ?? CODEX_FALLBACK_TITLE,
    lastActiveAt: new Date(updatedAt * 1_000).toISOString(),
  };
}

/**
 * Lists one directory's Codex conversations from Codex's own thread index, most recently updated
 * first. The index is read without rescanning rollouts: 32 ms against 19.6 s on a 26 GB store.
 */
export async function listCodexSessions(options: ListCodexSessionsOptions): Promise<SessionListResult> {
  const listPage = async (limit: number, cursor: string | undefined): Promise<ThreadPage> => {
    let reply: unknown;
    try {
      reply = await options.server.call({
        method: "thread/list",
        params: {
          cwd: [...options.aliases],
          sortKey: "updated_at",
          sortDirection: "desc",
          limit,
          useStateDbOnly: true,
          // Without this, Codex lists only the current provider's conversations.
          modelProviders: [],
          ...(cursor === undefined ? {} : { cursor }),
        },
        remainingMs: options.remainingMs,
        signal: options.signal,
      });
    } catch {
      throw new SessionListRefusal("Codex conversations could not be read");
    }
    return threadPage(reply);
  };

  const first = await listPage(SESSION_LIST_LIMIT, undefined);
  const skillsByCwd = new Map<string | undefined, readonly string[]>();
  const readSkills = async (cwd: string | undefined): Promise<readonly string[]> => {
    if (options.codexSkills === undefined) return [];
    const cached = skillsByCwd.get(cwd);
    if (cached !== undefined) return cached;
    const loaded = await options.codexSkills(cwd);
    skillsByCwd.set(cwd, loaded);
    return loaded;
  };
  let unreadable = 0;
  const entries: SessionListEntry[] = [];
  for (const thread of first.threads) {
    const rawCwd = asObject(thread)?.cwd;
    const entry = entryOf(thread, await readSkills(typeof rawCwd === "string" ? rawCwd : undefined));
    if (entry === undefined) {
      unreadable += 1;
    } else if (entries.length < SESSION_LIST_LIMIT) {
      entries.push(entry);
    }
  }
  let olderCount = 0;
  let cursor = first.nextCursor;
  let pages = 0;
  while (cursor !== null && pages < CODEX_COUNT_MAX_PAGES) {
    const page = await listPage(CODEX_COUNT_PAGE_SIZE, cursor);
    olderCount += page.threads.length;
    cursor = page.nextCursor;
    pages += 1;
  }
  return { entries, olderCount, complete: cursor === null, unreadable };
}

/** How codex-cli 0.160.1 answers thread/read for an id it holds no thread for (probe 2026-10-07). */
const THREAD_NOT_LOADED_CODE = -32600;

export type FindCodexSessionOptions = Readonly<{
  server: CodexAppServerClient;
  sessionId: string;
  aliases: readonly string[];
  resolvedDirectory: string;
  platform: NodeJS.Platform;
  signal: AbortSignal;
  remainingMs: () => number;
}>;

/** Whether one Codex thread exists and was recorded in the chosen folder, read from Codex's own index. */
export async function findCodexSession(options: FindCodexSessionOptions): Promise<boolean> {
  let reply: unknown;
  try {
    reply = await options.server.call({
      method: "thread/read",
      params: { threadId: options.sessionId, includeTurns: false },
      remainingMs: options.remainingMs,
      signal: options.signal,
    });
  } catch (error: unknown) {
    if (error instanceof CodexAppServerError && error.reason === "rpc-error" && error.rpcCode === THREAD_NOT_LOADED_CODE) {
      return false;
    }
    throw new SessionListRefusal("Codex conversations could not be read");
  }
  const cwd = asObject(asObject(reply)?.thread)?.cwd;
  if (typeof cwd !== "string" || cwd.length === 0) {
    throw new SessionListRefusal("Codex conversations could not be read");
  }
  if (matchesAnyAlias(cwd, options.aliases, options.platform)) return true;
  const realDirectory = await realpath(cwd).catch(() => undefined);
  if (realDirectory !== undefined && samePath(realDirectory, options.resolvedDirectory, options.platform)) return true;
  throw new CodexSessionElsewhere(cwd);
}
