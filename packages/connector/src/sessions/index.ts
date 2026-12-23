import type { MuseSessionServer } from "../muse-session.ts";
import type { CodexAppServerClient } from "../transcript/codex/app-server.ts";
import { findClaudeSession, findMovedClaudeSession, listClaudeSessions, type ClaudeSessionFileSystem } from "./claude.ts";
import { findCodexSession, listCodexSessions } from "./codex.ts";
import { findGeminiSession, findMuseSession } from "./muse.ts";
import { SessionListRefusal, type SessionFindRequest, type SessionLister } from "./types.ts";

export { directoryAliases } from "./aliases.ts";
export { CodexSessionElsewhere, SessionListRefusal, type SessionLister } from "./types.ts";

export type SessionListerOptions = Readonly<{
  claudeHome: string;
  codexServer: CodexAppServerClient;
  /** Builds a dedicated serve client for each muse find; absent, a muse find refuses as unreadable. */
  startMuseServer?: () => MuseSessionServer;
  /** Builds a dedicated ACP client for each gemini find; absent, a gemini find refuses as unreadable. */
  startGeminiServer?: (request: SessionFindRequest) => MuseSessionServer | Promise<MuseSessionServer>;
  platform?: NodeJS.Platform;
  claudeFileSystem?: ClaudeSessionFileSystem;
}>;

export function createSessionLister(options: SessionListerOptions): SessionLister {
  const platform = options.platform ?? process.platform;
  return {
    list: async (request) => request.kind === "muse" || request.kind === "gemini"
      ? Promise.reject(new SessionListRefusal(`${request.kind} conversations could not be read`))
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
      }),
    find: async (request) => request.kind === "gemini"
      ? await findHeldGeminiSession(options, request, platform)
      : request.kind === "muse"
      ? await findHeldMuseSession(options, request, platform)
      : request.kind === "claude"
      ? await findHeldClaudeSession(options, request, platform)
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

async function findHeldClaudeSession(options: SessionListerOptions, request: SessionFindRequest, platform: NodeJS.Platform): Promise<boolean> {
  const { claudeHome, claudeFileSystem } = options;
  const lookup = { claudeHome, sessionId: request.sessionId, aliases: request.aliases, resolvedDirectory: request.resolvedDirectory,
    platform, signal: request.signal, ...(claudeFileSystem === undefined ? {} : { fileSystem: claudeFileSystem }) };
  if (await findClaudeSession(lookup)) return true;
  return request.movedClaude === true && await findMovedClaudeSession(lookup);
}

async function findHeldMuseSession(
  options: SessionListerOptions,
  request: Readonly<{ sessionId: string; aliases: readonly string[]; resolvedDirectory: string; signal: AbortSignal; remainingMs: () => number }>,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (options.startMuseServer === undefined) {
    throw new SessionListRefusal("muse conversations could not be read");
  }
  return await findMuseSession({
    startServer: options.startMuseServer,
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
