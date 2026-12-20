import type { MuseSessionServer } from "../muse-session.ts";
import { MuseServeError, isRecord } from "../transcript/muse/serve-client.ts";
import { matchesAnyAlias } from "./aliases.ts";
import { SessionListRefusal } from "./types.ts";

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

/** Checks whether `agy` holds the exact conversation for the workspace via `agy acp` `session/list`. */
export async function findGeminiSession(options: FindMuseSessionOptions): Promise<boolean> {
  const server = options.startServer();
  let found = false;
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
        failure = new SessionListRefusal("gemini conversations could not be read");
        break;
      }
      const match: unknown = reply.sessions.find((entry: unknown) => isRecord(entry) && entry.sessionId === options.sessionId);
      if (isRecord(match)) {
        found = typeof match.cwd === "string" && match.cwd.length > 0
          && matchesAnyAlias(normalizeGeminiCwd(match.cwd, options.platform), options.aliases, options.platform);
        break;
      }
      const next = typeof reply.nextCursor === "string" && reply.nextCursor.length > 0 ? reply.nextCursor : undefined;
      if (next === undefined || seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
  } catch {
    failure = new SessionListRefusal("gemini conversations could not be read");
  }
  const exited = await server.stopAndWaitForExit();
  if (failure !== undefined || !exited) {
    throw failure ?? new SessionListRefusal("gemini conversations could not be read");
  }
  return found;
}
