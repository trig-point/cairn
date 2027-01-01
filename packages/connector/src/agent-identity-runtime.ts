import type { ProcessIdentity } from "./agent-identities.ts";
import { randomUUID } from "node:crypto";

import {
  AgentIdentityCache,
  cancelAgentSwitch, completeAgentSwitch, deleteAgentIdentity, saveAgentSwitch, updateAgentSwitch, updateHarnessEnd,
  readAgentIdentities,
  recordAgentIdentity,
  recordSessionRotations,
  relaunchAgentIdentity,
  rewriteIdentityHints,
  type IdentityDecision,
  type IdentityUpdate,
  type SessionRotation,
} from "./agent-identities.ts";
import { readSessionSettingsWithin, SESSION_READ_LIMIT_MS, type SessionSettingsReader } from "./session-settings.ts";
import type { AgentProcessReader } from "./agent-process-reader.ts";
import { archiveCodexThread, openCodexThread, type CodexThreadServer } from "./codex-thread.ts";
import type { MuseLaunch } from "./muse-launch-env.ts";
import { openGeminiSession, openMuseSession, type MuseSessionServer } from "./muse-session.ts";
import type { GeminiGatewayLaunchRoute } from "./actions/launch-flags.ts";
import { checkCodexHookTrust } from "./actions/codex-hook-trust.ts";
import type { AgentIdentityPort } from "./actions/executor.ts";
import type { UplinkTimer } from "./uplink/socket.ts";
import type { codexAppServerFromConfig } from "./transcript/codex/app-server.ts";

/** Persists store updates off the feed path, one write at a time. Waiting batches join, in order, so none is lost. */
export class IdentityHintWriter<Update = IdentityUpdate | IdentityDecision> {
  readonly #rewrite: (updates: readonly Update[]) => Promise<void>;
  readonly #onDiagnostic: (message: string, error?: unknown) => void;
  #writing: Promise<void> | undefined;
  #next: readonly Update[] | undefined;
  #failures = 0;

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
    this.#next = [...(this.#next ?? []), ...updates];
    this.#writing ??= this.#drain().finally(() => {
      this.#writing = undefined;
    });
  }

  /** How many writes failed, so a caller can tell that what it queued is not in the store. */
  public get failures(): number {
    return this.#failures;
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
        this.#failures += 1;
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

/** The read is bounded: one that never ended would stop every later rotation. */
async function withSessionChange(update: SessionRotation, { sessionSettings, timer, onDiagnostic }:
  Readonly<{ sessionSettings?: SessionSettingsReader; timer: UplinkTimer; onDiagnostic: (message: string, error?: unknown) => void }>): Promise<SessionRotation> {
  const { fromTuple, launchProcess } = update;
  if (sessionSettings === undefined || fromTuple.agent !== "claude" || fromTuple.kind !== "id") return update;
  const limit = new AbortController();
  const scheduled = timer.setTimeout(() => limit.abort(), SESSION_READ_LIMIT_MS);
  try {
    return { ...update, changed: await readSessionSettingsWithin(sessionSettings,
      { kind: "claude", sessionId: fromTuple.value, sinceMs: launchProcess.startedAtMs }, limit.signal,
      reason => onDiagnostic(`Session settings read cut off for claude session ${fromTuple.value}; kept what it found.`, reason)) };
  } catch (error: unknown) {
    onDiagnostic(`Session settings unreadable for claude session ${fromTuple.value}.`, error);
    return update;
  } finally {
    timer.clearTimeout(scheduled);
  }
}

/** A process that cannot be read is not proved gone. */
async function processReplacedOrGone({ pid, startedAtMs }: ProcessIdentity, reader: AgentProcessReader): Promise<boolean> {
  if (processGone(pid)) return true;
  const birth = await reader.readBirth(pid);
  // It may have left during the read, and the look at the process is the last thing before the answer.
  return birth === undefined ? processGone(pid) : birth.startedAtMs !== startedAtMs;
}

/** Only "no such process" proves it gone; a refusal to signal still names a live one. */
function processGone(pid: number): boolean {
  try { process.kill(pid, 0); }
  catch (error: unknown) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") return true;
    if (code !== "EPERM") throw error;
  }
  return false;
}

export function createAgentIdentities(options: Readonly<{
  path: string;
  herdrSession: string;
  /** Creates a short-lived server for a thread write or launch preflight. */
  startCodexThreadServer: (configArgs: readonly string[], invocation?: Parameters<typeof codexAppServerFromConfig>[0]["invocation"],
    onDiagnostic?: (message: string, error?: unknown) => void) => CodexThreadServer;
  /** Builds a dedicated serve client for each muse session create. */
  startMuseSessionServer: (cwd: string, muse: MuseLaunch) => MuseSessionServer;
  /** Builds a dedicated ACP client for each gemini session create. */
  startGeminiSessionServer?: (cwd: string, gatewayRoute: GeminiGatewayLaunchRoute | undefined) => Promise<MuseSessionServer>;
  timer: UplinkTimer;
  processReader?: AgentProcessReader | undefined;
  /** A rotation carries the old session's settings over, since the new session's file has no record of them. */
  sessionSettings?: SessionSettingsReader;
  onDiagnostic: (message: string, error?: unknown) => void;
}>): ConnectorAgentIdentities {
  const switches = new AgentIdentityCache(options.path, (message) => options.onDiagnostic(message));
  return {
    ...(options.processReader === undefined ? {} : {
      processes: {
        reader: options.processReader,
        rotations: new IdentityHintWriter<SessionRotation>(
          async (updates) => await recordSessionRotations(options.path,
            await Promise.all(updates.map(async update => await withSessionChange(update, options)))),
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
      saveSwitch: async (candidate, checks) => await saveAgentSwitch(options.path, candidate, checks),
      cancelSwitch: async (switchId, assertWanted, unmark, keepClosed) =>
        await cancelAgentSwitch(options.path, switchId, assertWanted, unmark, keepClosed,
          options.processReader === undefined ? undefined : async (target) => await processReplacedOrGone(target, options.processReader!)),
      peek: () => switches.current(),
      updateHarnessEnd: (id, change) => updateHarnessEnd(options.path, id, change),
      updateSwitch: async (switchId, change) => await updateAgentSwitch(options.path, switchId, change),
      completeSwitch: async (switchId, launched) => await completeAgentSwitch(options.path, switchId, launched),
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
        startServer: () => {
          if (request.muse === undefined) throw new Error("A Muse session needs the gateway's settings");
          return options.startMuseSessionServer(request.cwd, request.muse);
        },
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
