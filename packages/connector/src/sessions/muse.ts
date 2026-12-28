import { open, readdir } from "node:fs/promises";
import { join } from "node:path";

import type { MuseSessionServer } from "../muse-session.ts";
import { MuseServeError, isRecord } from "../transcript/muse/serve-client.ts";
import { matchesAnyAlias } from "./aliases.ts";
import { SESSION_LIST_LIMIT, SessionListRefusal, sessionTitle, type SessionListEntry, type SessionListResult } from "./types.ts";

export type FindMuseSessionOptions = Readonly<{
  startServer: () => MuseSessionServer;
  sessionId: string;
  aliases: readonly string[];
  resolvedDirectory: string;
  platform: NodeJS.Platform;
  signal: AbortSignal;
  remainingMs: () => number;
}>;

/**
 * Whether muse holds that session for that folder, read from its own host: `session/read`
 * metadata only, on a serve child stopped and awaited before this settles, so a following
 * `muse resume` never meets a live host holding the session. An unreadable store refuses
 * rather than reading as "not held", and so does a child whose exit was not confirmed.
 */
export async function findMuseSession(options: FindMuseSessionOptions): Promise<boolean> {
  const server = options.startServer();
  let found = false;
  let failure: SessionListRefusal | undefined;
  try {
    const reply = await server.call({
      method: "session/read",
      params: { sessionId: options.sessionId, excludeItems: true },
      remainingMs: options.remainingMs,
      signal: options.signal,
    });
    const session = isRecord(reply) ? reply.session : undefined;
    const workspaceRoot = isRecord(session) ? session.workspaceRoot : undefined;
    if (typeof workspaceRoot !== "string") {
      failure = new SessionListRefusal("muse conversations could not be read");
    } else {
      found = matchesAnyAlias(workspaceRoot, options.aliases, options.platform);
    }
  } catch (error: unknown) {
    if (error instanceof MuseServeError && error.rpcKind === "sessionNotFound") {
      found = false;
    } else {
      failure = new SessionListRefusal("muse conversations could not be read");
    }
  }
  const exited = await server.stopAndWaitForExit();
  if (failure !== undefined) {
    throw failure;
  }
  if (!exited) {
    throw new SessionListRefusal("muse conversations could not be read");
  }
  return found;
}

const MAX_LIST_PAGES = 16;

// `agy acp` emits file-URI paths like `/C:/repo` on Windows.
function normalizeGeminiCwd(rawPath: string, platform: NodeJS.Platform): string {
  return platform === "win32" && /^\/[A-Za-z]:\//u.test(rawPath) ? rawPath.slice(1) : rawPath;
}

/** How one CLI's `session/list` is asked and read; the paging and the rules on top are shared. */
type SavedStore = Readonly<{
  unread: string;
  host: string;
  params: (directory: string) => Readonly<Record<string, unknown>>;
  /** Undefined for a row that is not a conversation of the person's own. */
  read: (entry: Record<string, unknown>, platform: NodeJS.Platform) => Readonly<{ folder: unknown; writtenAt: unknown; titles: readonly unknown[] }> | undefined;
}>;

const GEMINI_STORE: SavedStore = {
  unread: "gemini conversations could not be read",
  host: "agy acp",
  params: (directory) => ({ cwd: directory }),
  read: (entry, platform) => ({
    folder: typeof entry.cwd === "string" ? normalizeGeminiCwd(entry.cwd, platform) : undefined,
    writtenAt: entry.updatedAt,
    titles: [entry.title],
  }),
};

const MUSE_STORE: SavedStore = {
  unread: "muse conversations could not be read",
  host: "muse serve",
  // Every folder is asked for: Muse matches a folder by one exact spelling, and a folder has several.
  params: () => ({ limit: 200 }),
  read: (entry) => entry.kind !== undefined && entry.kind !== "root" ? undefined : {
    folder: entry.workspaceRoot,
    writtenAt: entry.lastActivityAt ?? entry.updatedAt,
    titles: [entry.title, entry.firstUserPrompt],
  },
};

type ReadSavedOptions = Readonly<{
  startServer: () => MuseSessionServer | Promise<MuseSessionServer>;
  resolvedDirectory: string;
  signal: AbortSignal;
  remainingMs: () => number;
}>;

/** Pages through `session/list` until `take` answers true; false when the page bound cut the read short. */
async function readSavedSessions(store: SavedStore, options: ReadSavedOptions, take: (entries: readonly unknown[]) => boolean): Promise<boolean> {
  const unread = (cause: unknown) => new SessionListRefusal(store.unread, { cause });
  let server: MuseSessionServer;
  try {
    server = await options.startServer();
  } catch (error: unknown) {
    throw unread(error);
  }
  let complete = false;
  let failure: SessionListRefusal | undefined;
  try {
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const reply = await server.call({
        method: "session/list",
        params: { ...store.params(options.resolvedDirectory), ...(cursor === undefined ? {} : { cursor }) },
        remainingMs: options.remainingMs,
        signal: options.signal,
      });
      if (!isRecord(reply) || !Array.isArray(reply.sessions)) {
        failure = unread(new Error("session/list answered without sessions"));
        break;
      }
      const done = take(reply.sessions);
      const next = typeof reply.nextCursor === "string" && reply.nextCursor.length > 0 ? reply.nextCursor : undefined;
      if (done || next === undefined || seen.has(next)) {
        complete = done || next === undefined;
        break;
      }
      seen.add(next);
      cursor = next;
    }
  } catch (error: unknown) {
    failure = unread(error);
  }
  const exited = await server.stopAndWaitForExit();
  if (failure !== undefined || !exited) {
    throw failure ?? unread(new Error(`${store.host} did not exit`));
  }
  return complete;
}

type FolderOptions = Readonly<{ aliases: readonly string[]; platform: NodeJS.Platform }>;

function inFolder(folder: unknown, options: FolderOptions): boolean {
  return typeof folder === "string" && folder.length > 0 && matchesAnyAlias(folder, options.aliases, options.platform);
}

/** Checks whether `agy` holds the exact conversation for the workspace via `agy acp` `session/list`. */
export async function findGeminiSession(options: FindMuseSessionOptions): Promise<boolean> {
  let found = false;
  await readSavedSessions(GEMINI_STORE, options, (sessions) => {
    const match = sessions.find((entry) => isRecord(entry) && entry.sessionId === options.sessionId);
    if (isRecord(match)) found = inFolder(GEMINI_STORE.read(match, options.platform)?.folder, options);
    return isRecord(match);
  });
  return found;
}

type ListOptions = ReadSavedOptions & FolderOptions;

async function listSavedSessions(store: SavedStore, options: ListOptions): Promise<SessionListResult> {
  const found: SessionListEntry[] = [];
  let unreadable = 0;
  const complete = await readSavedSessions(store, options, (sessions) => {
    for (const entry of sessions) {
      const row = isRecord(entry) ? store.read(entry, options.platform) : undefined;
      if (isRecord(entry) && row === undefined) continue;
      const writtenAt = typeof row?.writtenAt === "string" ? Date.parse(row.writtenAt) : Number.NaN;
      if (!isRecord(entry) || typeof entry.sessionId !== "string" || entry.sessionId.length === 0 || Number.isNaN(writtenAt)) {
        unreadable += 1;
      } else if (inFolder(row?.folder, options)) {
        // A conversation the CLI has not named yet is still one to resume.
        const title = row?.titles.map((text) => typeof text === "string" ? sessionTitle(text) : undefined)
          .find((text) => text !== undefined) ?? entry.sessionId.slice(0, 8);
        found.push({ sessionId: entry.sessionId, title, lastActiveAt: new Date(writtenAt).toISOString() });
      }
    }
    return false;
  });
  found.sort((left, right) => right.lastActiveAt.localeCompare(left.lastActiveAt));
  return { entries: found.slice(0, SESSION_LIST_LIMIT), olderCount: Math.max(0, found.length - SESSION_LIST_LIMIT), complete, unreadable };
}

/** The folder's saved Gemini conversations, newest first. */
export async function listGeminiSessions(options: ListOptions): Promise<SessionListResult> {
  return await listSavedSessions(GEMINI_STORE, options);
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

/**
 * Why each unopenable session file could not be opened; none is read. `muse serve` leaves out what it
 * cannot open and says nothing, so an unreadable folder is refused here rather than listed as empty.
 */
async function unopenedMuseFiles(folder: string, depth: number, signal: AbortSignal,
  failures: unknown[] = []): Promise<readonly unknown[]> {
  if (signal.aborted) throw new SessionListRefusal(MUSE_STORE.unread, { cause: signal.reason });
  if (depth === 0) {
    try {
      await (await open(join(folder, "session.jsonl"), "r")).close();
    } catch (error: unknown) {
      if (!isMissing(error)) failures.push(error);
    }
    return failures;
  }
  let entries;
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch (error: unknown) {
    if (isMissing(error)) return failures;
    throw new SessionListRefusal(MUSE_STORE.unread, { cause: error });
  }
  for (const entry of entries) {
    if (entry.isDirectory()) await unopenedMuseFiles(join(folder, entry.name), depth - 1, signal, failures);
  }
  return failures;
}

/** The folder's saved Muse conversations, newest first. */
export async function listMuseSessions(options: ListOptions & Readonly<{ museHome: string }>): Promise<SessionListResult> {
  // Sessions sit at `sessions/YYYY/MM/DD/<id>`.
  const unopened = await unopenedMuseFiles(join(options.museHome, "sessions"), 4, options.signal);
  const listed = await listSavedSessions(MUSE_STORE, options);
  return { ...listed, unreadable: listed.unreadable + unopened.length };
}
