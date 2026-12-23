import { randomUUID } from "node:crypto";

import {
  AgentIdentityCache,
  deleteAgentIdentity,
  readAgentIdentities,
  recordAgentIdentity,
  recordSessionRotations,
  relaunchAgentIdentity,
  rewriteIdentityHints,
  type IdentityDecision,
  type IdentityUpdate,
  type SessionRotation,
} from "./agent-identities.ts";
import type { AgentProcessReader } from "./agent-process-reader.ts";
import { archiveCodexThread, openCodexThread, type CodexThreadServer } from "./codex-thread.ts";
import { openGeminiSession, openMuseSession, type MuseSessionServer } from "./muse-session.ts";
import type { GeminiGatewayLaunchRoute } from "./actions/launch-flags.ts";
import { checkCodexHookTrust } from "./actions/codex-hook-trust.ts";
import type { AgentIdentityPort } from "./actions/executor.ts";
import type { UplinkTimer } from "./uplink/socket.ts";
import type { codexAppServerFromConfig } from "./transcript/codex/app-server.ts";

/**
 * Persists store updates off the feed path, one write at a time. Waiting batches join, in order, except
 * that a newer list's decision replaces a waiting one.
 */
export class IdentityHintWriter<Update = IdentityUpdate | IdentityDecision> {
  readonly #rewrite: (updates: readonly Update[]) => Promise<void>;
  readonly #onDiagnostic: (message: string, error?: unknown) => void;
  #writing: Promise<void> | undefined;
  #next: readonly Update[] | undefined;

  public constructor(
    rewrite: (updates: readonly Update[]) => Promise<void>,
    onDiagnostic: (message: string, error?: unknown) => void,
  ) {
    this.#rewrite = rewrite;
    this.#onDiagnostic = onDiagnostic;
  }

  public get busy(): boolean {
    return this.#writing !== undefined;
  }

  public write(updates: readonly Update[]): void {
    const replaces = updates.some((entry) => typeof entry === "function");
    const kept = (this.#next ?? []).filter((entry) => !replaces || typeof entry !== "function");
    this.#next = [...kept, ...updates];
    this.#writing ??= this.#drain().finally(() => {
      this.#writing = undefined;
    });
  }

  /** Settles once no write is in flight or queued. */
  public async idle(): Promise<void> {
    while (this.#writing !== undefined) {
      await this.#writing;
    }
  }

  async #drain(): Promise<void> {
    while (this.#next !== undefined) {
      const updates = this.#next;
      this.#next = undefined;
      try {
        await this.#rewrite(updates);
      } catch (error: unknown) {
        this.#onDiagnostic("could not write agent identity updates", error);
      }
    }
  }
}

export type ConnectorAgentIdentities = Readonly<{
  port: AgentIdentityPort;
  cache: AgentIdentityCache;
  hintWriter: IdentityHintWriter;
  /** Absent, the Bypass mark follows the launch session alone and a new session is never followed, as when a process cannot be read. */
  processes?: Readonly<{
    reader: AgentProcessReader;
    rotations: IdentityHintWriter<SessionRotation>;
  }>;
}>;

export function createAgentIdentities(options: Readonly<{
  path: string;
  herdrSession: string;
  /** Creates a short-lived server for a thread write or launch preflight. */
  startCodexThreadServer: (configArgs: readonly string[], invocation?: Parameters<typeof codexAppServerFromConfig>[0]["invocation"],
    onDiagnostic?: (message: string, error?: unknown) => void) => CodexThreadServer;
  /** Builds a dedicated serve client for each muse session create. */
  startMuseSessionServer: (cwd: string) => MuseSessionServer;
  /** Builds a dedicated ACP client for each gemini session create. */
  startGeminiSessionServer?: (cwd: string, gatewayRoute: GeminiGatewayLaunchRoute | undefined) => Promise<MuseSessionServer>;
  timer: UplinkTimer;
  processReader?: AgentProcessReader;
  onDiagnostic: (message: string, error?: unknown) => void;
}>): ConnectorAgentIdentities {
  return {
    ...(options.processReader === undefined ? {} : {
      processes: {
        reader: options.processReader,
        rotations: new IdentityHintWriter<SessionRotation>(
          async (updates) => await recordSessionRotations(options.path, updates),
          options.onDiagnostic,
        ),
      },
    }),
    port: {
      herdrSession: options.herdrSession,
      read: async () => await readAgentIdentities(options.path),
      record: async (record, listedTuples) => await recordAgentIdentity(options.path, record, listedTuples),
      relaunch: async (request) => await relaunchAgentIdentity(options.path, request),
      forget: async (cairnAgentId, launchId) => await deleteAgentIdentity(options.path, cairnAgentId, launchId),
      newClaudeSessionId: () => randomUUID(),
      openCodexThread: async ({ configArgs, invocation, ...request }) => await openCodexThread({
        ...request,
        startServer: () => options.startCodexThreadServer(configArgs, invocation),
        onDiagnostic: options.onDiagnostic,
      }),
      codexHookTrust: async (context, args, signal, budgetMs, clock) => await checkCodexHookTrust(
        context, args, signal, budgetMs,
        (configArgs, invocation) => options.startCodexThreadServer(configArgs, invocation, () => undefined),
        clock,
      ),
      openMuseSession: async (request) => await openMuseSession({
        ...request,
        startServer: () => options.startMuseSessionServer(request.cwd),
        onDiagnostic: options.onDiagnostic,
      }),
      ...(options.startGeminiSessionServer === undefined ? {} : {
        openGeminiSession: async (request) => {
          const server = await options.startGeminiSessionServer!(request.cwd, request.gatewayRoute);
          return await openGeminiSession({ ...request, startServer: () => server, onDiagnostic: options.onDiagnostic });
        },
      }),
      archiveCodexThread: async (request) => {
        await archiveCodexThread({
          ...request,
          startServer: () => options.startCodexThreadServer([]),
          timer: options.timer,
          onDiagnostic: options.onDiagnostic,
        });
      },
    },
    cache: new AgentIdentityCache(options.path, (message) => options.onDiagnostic(message)),
    hintWriter: new IdentityHintWriter(
      async (updates) => await rewriteIdentityHints(options.path, updates),
      options.onDiagnostic,
    ),
  };
}
