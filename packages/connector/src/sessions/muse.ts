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

const MAX_GEMINI_LIST_PAGES = 16;

// `agy acp` emits file-URI paths like `/C:/repo` on Windows.
function normalizeGeminiCwd(rawPath: string, platform: NodeJS.Platform): string {
  return platform === "win32" && /^\/[A-Za-z]:\//u.test(rawPath) ? rawPath.slice(1) : rawPath;
}

type ReadGeminiOptions = Readonly<{
  startServer: () => MuseSessionServer | Promise<MuseSessionServer>;
  resolvedDirectory: string;
  signal: AbortSignal;
  remainingMs: () => number;
}>;

/** Pages through `agy acp` `session/list` until `take` answers true; false when the page bound cut the read short. */
async function readGeminiSessions(options: ReadGeminiOptions, take: (entries: readonly unknown[]) => boolean): Promise<boolean> {
  const unread = (cause: unknown) => new SessionListRefusal("gemini conversations could not be read", { cause });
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
    for (let page = 0; page < MAX_GEMINI_LIST_PAGES; page += 1) {
      const reply = await server.call({
        method: "session/list",
        params: { cwd: options.resolvedDirectory, ...(cursor === undefined ? {} : { cursor }) },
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
    throw failure ?? unread(new Error("agy acp did not exit"));
  }
  return complete;
}

function inFolder(entry: Record<string, unknown>, options: Readonly<{ aliases: readonly string[]; platform: NodeJS.Platform }>): boolean {
  return typeof entry.cwd === "string" && entry.cwd.length > 0
    && matchesAnyAlias(normalizeGeminiCwd(entry.cwd, options.platform), options.aliases, options.platform);
}

/** Checks whether `agy` holds the exact conversation for the workspace via `agy acp` `session/list`. */
export async function findGeminiSession(options: FindMuseSessionOptions): Promise<boolean> {
  let found = false;
  await readGeminiSessions(options, (sessions) => {
    const match = sessions.find((entry) => isRecord(entry) && entry.sessionId === options.sessionId);
    if (isRecord(match)) found = inFolder(match, options);
    return isRecord(match);
  });
  return found;
}

/** The folder's saved Gemini conversations, newest first. */
export async function listGeminiSessions(
  options: ReadGeminiOptions & Readonly<{ aliases: readonly string[]; platform: NodeJS.Platform }>,
): Promise<SessionListResult> {
  const found: SessionListEntry[] = [];
  let unreadable = 0;
  const complete = await readGeminiSessions(options, (sessions) => {
    for (const entry of sessions) {
      const writtenAt = isRecord(entry) && typeof entry.updatedAt === "string" ? Date.parse(entry.updatedAt) : Number.NaN;
      if (!isRecord(entry) || typeof entry.sessionId !== "string" || entry.sessionId.length === 0 || Number.isNaN(writtenAt)) {
        unreadable += 1;
      } else if (inFolder(entry, options)) {
        // A conversation agy has not named yet is still one to resume.
        const title = (typeof entry.title === "string" ? sessionTitle(entry.title) : undefined) ?? entry.sessionId.slice(0, 8);
        found.push({ sessionId: entry.sessionId, title, lastActiveAt: new Date(writtenAt).toISOString() });
      }
    }
    return false;
  });
  found.sort((left, right) => right.lastActiveAt.localeCompare(left.lastActiveAt));
  return { entries: found.slice(0, SESSION_LIST_LIMIT), olderCount: Math.max(0, found.length - SESSION_LIST_LIMIT), complete, unreadable };
}
