import type { MuseLaunch } from "../muse-launch-env.ts";
import { resolveMuseHome } from "../muse-session-launch.ts";
import type { MuseSessionServer } from "../muse-session.ts";
import type { CodexAppServerClient } from "../transcript/codex/app-server.ts";
import { findResumableClaudeSession, listClaudeSessions, type ClaudeSessionFileSystem } from "./claude.ts";
import { findCodexSession, listCodexSessions } from "./codex.ts";
import { findGeminiSession, findMuseSession, listGeminiSessions, listMuseSessions } from "./muse.ts";
import { SessionListRefusal, type SessionFindRequest, type SessionLister, type SessionListRequest, type SessionListResult } from "./types.ts";

export { directoryAliases } from "./aliases.ts";
export { CodexSessionElsewhere, SessionListRefusal, SessionSavedTwice, type SessionLister } from "./types.ts";

export type SessionListerOptions = Readonly<{
  claudeHome: string;
  codexServer: CodexAppServerClient;
  codexSkills?: ((cwd: string | undefined) => Promise<readonly string[]> | readonly string[]) | undefined;
  /** Builds a dedicated serve client for each muse find; absent, a muse find refuses as unreadable. */
  startMuseServer?: (muse: MuseLaunch) => MuseSessionServer;
  /** Builds a dedicated ACP client for each gemini find; absent, a gemini find refuses as unreadable. */
  startGeminiServer?: (request: SessionFindRequest) => MuseSessionServer | Promise<MuseSessionServer>;
  /** Builds a dedicated ACP client for each gemini list; absent, a gemini list refuses as unreadable. */
  startGeminiListServer?: (resolvedDirectory: string, signal: AbortSignal) => MuseSessionServer | Promise<MuseSessionServer>;
  /** Builds a dedicated serve client for each muse list; absent, a muse list refuses as unreadable. */
  startMuseListServer?: () => MuseSessionServer;
  museHome?: string;
  platform?: NodeJS.Platform;
  claudeFileSystem?: ClaudeSessionFileSystem;
}>;

export function createSessionLister(options: SessionListerOptions): SessionLister {
  const platform = options.platform ?? process.platform;
  return {
    list: async (request) => request.kind === "muse"
      ? await listHeldMuseSessions(options, request, platform)
      : request.kind === "gemini"
      ? await listHeldGeminiSessions(options, request, platform)
      : request.kind === "claude"
      ? await listClaudeSessions({
        claudeHome: options.claudeHome,
        aliases: request.aliases,
        resolvedDirectory: request.resolvedDirectory,
        platform,
        signal: request.signal,
        ...(options.claudeFileSystem === undefined ? {} : { fileSystem: options.claudeFileSystem }),
      })
      : await listCodexSessions({
        server: options.codexServer,
        aliases: request.aliases,
        signal: request.signal,
        remainingMs: request.remainingMs,
        codexSkills: options.codexSkills,
      }),
    find: async (request) => request.kind === "gemini"
      ? await findHeldGeminiSession(options, request, platform)
      : request.kind === "muse"
      ? await findHeldMuseSession(options, request, platform)
      : request.kind === "claude"
      ? await findResumableClaudeSession({
        claudeHome: options.claudeHome,
        sessionId: request.sessionId,
        signal: request.signal,
        ...(options.claudeFileSystem === undefined ? {} : { fileSystem: options.claudeFileSystem }),
      })
      : await findCodexSession({
        server: options.codexServer,
        sessionId: request.sessionId,
        aliases: request.aliases,
        resolvedDirectory: request.resolvedDirectory,
        platform,
        signal: request.signal,
        remainingMs: request.remainingMs,
      }),
  };
}

async function listHeldGeminiSessions(
  options: SessionListerOptions,
  request: SessionListRequest,
  platform: NodeJS.Platform,
): Promise<SessionListResult> {
  const start = options.startGeminiListServer;
  if (start === undefined) {
    throw new SessionListRefusal("gemini conversations could not be read");
  }
  return await listGeminiSessions({
    startServer: () => start(request.resolvedDirectory, request.signal),
    aliases: request.aliases,
    resolvedDirectory: request.resolvedDirectory,
    platform,
    signal: request.signal,
    remainingMs: request.remainingMs,
  });
}

async function listHeldMuseSessions(
  options: SessionListerOptions,
  request: SessionListRequest,
  platform: NodeJS.Platform,
): Promise<SessionListResult> {
  const start = options.startMuseListServer;
  if (start === undefined) {
    throw new SessionListRefusal("muse conversations could not be read");
  }
  return await listMuseSessions({
    startServer: start,
    museHome: options.museHome ?? resolveMuseHome(),
    aliases: request.aliases,
    resolvedDirectory: request.resolvedDirectory,
    platform,
    signal: request.signal,
    remainingMs: request.remainingMs,
  });
}

async function findHeldMuseSession(
  options: SessionListerOptions,
  request: SessionFindRequest,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const { startMuseServer } = options;
  const { muse } = request;
  if (startMuseServer === undefined || muse === undefined) {
    throw new SessionListRefusal("muse conversations could not be read");
  }
  return await findMuseSession({
    startServer: () => startMuseServer(muse),
    sessionId: request.sessionId,
    aliases: request.aliases,
    resolvedDirectory: request.resolvedDirectory,
    platform,
    signal: request.signal,
    remainingMs: request.remainingMs,
  });
}

async function findHeldGeminiSession(
  options: SessionListerOptions,
  request: SessionFindRequest,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (options.startGeminiServer === undefined) {
    throw new SessionListRefusal("gemini conversations could not be read");
  }
  const server = await options.startGeminiServer(request);
  return await findGeminiSession({
    startServer: () => server,
    sessionId: request.sessionId,
    aliases: request.aliases,
    resolvedDirectory: request.resolvedDirectory,
    platform,
    signal: request.signal,
    remainingMs: request.remainingMs,
  });
}
