import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { win32 } from "node:path";
import { agentKindAcceptsEffort, isCodexSpeed, supportedAgentKindFor, unpaidModel, type AgentEffortLevel, type CodexSpeed } from "@cairn/contract";
import type { RawAgentSnapshot, RawFeedEvent, RawLiveLaunch } from "@cairn/contract/fleet";
import type { CodexAppServerClient } from "./transcript/codex/app-server.ts";
import { CLAUDE_PERMISSION_MODES } from "./claude-mode.ts";
import { plausibleModel, type SettingsBypass } from "./claude-settings-launch.ts";
import { agentProcessId, codexProcessPermissionMode, geminiProcessPermissionMode, harnessArgv, type CodexModeRecord } from "./launch-readback.ts";
import { paneProcessInfoFrom } from "./process-capture.ts";
import { codexSessionFile } from "./sessions/tokens.ts";
import { isKnownErrorCode, maskedTurn, turnFromCodexRecord, withWork, workFromCodexRecord, type LastTurn, type LiveReading } from "./last-turn.ts";
import { codexRolloutPath, scanCodexRollout, SESSION_READ_LIMIT_MS } from "./session-settings.ts";
import { SessionLocks } from "./transcript/indexed-paging.ts";
import type { ProcessReading, ProcessReadings } from "./agent-identity-binder.ts";
import { transcriptMask, type OpenMask } from "./transcript/mask.ts";

type LivePermissionMode = NonNullable<RawAgentSnapshot["live_permission_mode"]>;

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function isPermissionModeRecord(harness: string, value: unknown): boolean {
  const record = object(value);
  const settings = harness === "codex" && isCodexSettingsEvent(record) ? object(object(record?.payload)?.thread_settings) : undefined;
  return harness === "claude"
    ? record?.isSidechain !== true && (record?.type === "permission-mode" || (record?.type === "user" && Object.hasOwn(record, "permissionMode")))
    : harness === "codex" && (record?.type === "turn_context"
      || (settings !== undefined && (Object.hasOwn(settings, "approval_policy") || Object.hasOwn(settings, "permission_profile"))));
}

// Codex writes this for a change of its permissions that no turn has followed yet.
function isCodexSettingsEvent(record: Record<string, unknown> | undefined): boolean {
  return record?.type === "event_msg" && object(record.payload)?.type === "thread_settings_applied";
}

export function permissionModeFromRecord(harness: string, value: unknown): LivePermissionMode | undefined {
  if (!isPermissionModeRecord(harness, value)) return undefined;
  const record = object(value)!;
  if (harness === "claude") {
    const mode = record.permissionMode;
    return typeof mode === "string" && Object.hasOwn(CLAUDE_PERMISSION_MODES, mode)
      ? CLAUDE_PERMISSION_MODES[mode as keyof typeof CLAUDE_PERMISSION_MODES] : undefined;
  }
  return isCodexSettingsEvent(record) ? codexSettingsMode(object(object(record.payload)?.thread_settings)) : codexTurnMode(object(record.payload));
}

// "granular" is written as an object that says what is asked about.
function isCodexApproval(approval: unknown): boolean {
  return ["never", "on-request", "on-failure", "untrusted"].includes(String(approval)) || object(object(approval)?.granular) !== undefined;
}

function codexTurnMode(payload: Record<string, unknown> | undefined): LivePermissionMode | undefined {
  const sandbox = object(payload?.sandbox_policy)?.type;
  const approval = payload?.approval_policy;
  if (!isCodexApproval(approval) || !["danger-full-access", "workspace-write", "read-only", "external-sandbox"].includes(String(sandbox))) return undefined;
  return approval === "never" && sandbox === "danger-full-access" ? "bypass" : "default";
}

// A "disabled" permission profile is no sandbox at all.
function codexSettingsMode(settings: Record<string, unknown> | undefined): LivePermissionMode | undefined {
  const profile = object(settings?.permission_profile)?.type;
  const approval = settings?.approval_policy;
  if (!isCodexApproval(approval) || !["disabled", "managed", "external"].includes(String(profile))) return undefined;
  return approval === "never" && profile === "disabled" ? "bypass" : "default";
}

const MAX_READ_BYTES = 1024 * 1024;

function turnLaunch(value: unknown): RawLiveLaunch | undefined {
  const payload = object(object(value)?.payload);
  const named = plausibleModel(typeof payload?.model === "string" ? payload.model : undefined);
  if (named === undefined) return undefined;
  const effort = payload?.effort;
  return {
    model: unpaidModel(named),
    ...(typeof effort === "string" && agentKindAcceptsEffort("codex", effort) ? { effort: effort as AgentEffortLevel } : {}),
  };
}

type SpeedReading = Readonly<{ model: string; speed: CodexSpeed; atMs: number }>;

function speedReading(record: Record<string, unknown> | undefined): SpeedReading | undefined {
  const settings = object(object(record?.payload)?.thread_settings);
  const atMs = Date.parse(String(record?.timestamp));
  if (settings?.model_provider_id !== "openai" || typeof settings.model !== "string"
    || !isCodexSpeed(settings.service_tier) || !Number.isFinite(atMs)) return undefined;
  return { model: settings.model, speed: settings.service_tier, atMs };
}

type RolloutState = { speed?: SpeedReading | undefined; path: string; identity: string; offset: number; anchor: string; mode: LivePermissionMode | undefined; modeAtMs?: number | undefined; modeUnread?: boolean | undefined; sawMode?: boolean | undefined; unfinished?: boolean | undefined; launch?: RawLiveLaunch | undefined; pending?: RawLiveLaunch | undefined; lastTurn?: LastTurn | undefined; workedAt?: string | undefined; asked?: number | undefined; pendingAsked?: number | undefined };

/** Moves the state's launch and turn along the records, and returns the mode after the last one. */
function followRecords(state: RolloutState, lines: readonly string[], before: LivePermissionMode | undefined): LivePermissionMode | undefined {
  let mode = before;
  for (const line of lines) {
    let record: unknown;
    try { record = JSON.parse(line); } catch { mode = undefined; state.sawMode = true; state.modeUnread = true; state.modeAtMs = undefined; state.lastTurn = undefined; state.speed = undefined; continue; }
    if (isCodexSettingsEvent(object(record))) state.speed = speedReading(object(record));
    state.workedAt = workFromCodexRecord(record) ?? state.workedAt;
    const turn = turnFromCodexRecord(record);
    if (turn !== undefined) state.lastTurn = turn === null ? undefined : withWork(turn, state.workedAt);
    if (isModelReply(record)) {
      state.launch = state.pending ?? state.launch;
      state.asked = state.pendingAsked ?? state.asked;
      state.pending = undefined;
      state.pendingAsked = undefined;
    }
    if (!isPermissionModeRecord("codex", record)) continue;
    state.sawMode = true;
    mode = permissionModeFromRecord("codex", record);
    state.modeUnread = mode === undefined;
    const atMs = Date.parse(String(object(record)?.timestamp));
    state.modeAtMs = mode !== undefined && Number.isFinite(atMs) ? atMs : undefined;
    if (object(record)?.type !== "turn_context") continue;
    state.pending = turnLaunch(record);
    state.pendingAsked = Date.parse(String(object(record)?.timestamp)) || undefined;
  }
  return mode;
}

// What only the model writes. Codex records the turn's settings before it asks.
function isModelReply(value: unknown): boolean {
  const record = object(value);
  if (record?.type !== "response_item") return false;
  const payload = object(record.payload);
  return payload?.type === "message" ? payload.role === "assistant"
    : ["reasoning", "function_call", "custom_tool_call", "local_shell_call", "web_search_call"].includes(String(payload?.type));
}

export class CodexPermissionModeReader {
  readonly #server: CodexAppServerClient | undefined;
  readonly #home: string;
  readonly #states = new Map<string, RolloutState>();
  readonly #openMask: OpenMask;
  readonly #offersFast: (model: string) => boolean;
  readonly #options: Readonly<{ scan?: typeof scanCodexRollout; onDiagnostic?: (message: string, error?: unknown) => void }>;
  readonly #locks = new SessionLocks();

  /** Without a server, a session's file is looked for under the day its ID names. */
  public constructor(server: CodexAppServerClient | undefined, codexHome: string, openMask: OpenMask = transcriptMask([]),
    offersFast: (model: string) => boolean = () => false,
    options: Readonly<{ scan?: typeof scanCodexRollout; onDiagnostic?: (message: string, error?: unknown) => void }> = {}) {
    this.#openMask = openMask;
    this.#server = server;
    this.#home = codexHome;
    this.#offersFast = offersFast;
    this.#options = options;
  }

  public speed(sessionId: string, sinceMs: number): CodexSpeed | undefined {
    const reading = this.#states.get(sessionId)?.speed;
    return reading !== undefined && reading.atMs >= sinceMs && this.#offersFast(reading.model)
      ? reading.speed : undefined;
  }

  public async readSpeed(sessionId: string, sinceMs: number): Promise<CodexSpeed | undefined> {
    await this.readLive(sessionId);
    return this.speed(sessionId, sinceMs);
  }

  public async read(sessionId: string): Promise<LivePermissionMode | undefined> {
    return (await this.readLive(sessionId)).permissionMode;
  }

  /** A restart needs the latest mode even when it predates the feed reader's window. */
  public async readFresh(sessionId: string): Promise<CodexModeRecord> {
    if (!/^[0-9a-f-]{36}$/iu.test(sessionId)) return { kind: "unread" };
    const signal = AbortSignal.timeout(SESSION_READ_LIMIT_MS);
    const path = await (this.#server === undefined ? codexSessionFile(this.#home, sessionId)
      : codexRolloutPath(this.#server, this.#home, sessionId, signal));
    if (path === undefined) return { kind: "unread" };
    return await this.#scanModeRecord(path, sessionId, signal);
  }

  async #scanModeRecord(path: string, sessionId: string, signal: AbortSignal): Promise<CodexModeRecord> {
    let found: CodexModeRecord = { kind: "none" };
    await (this.#options.scan ?? scanCodexRollout)(path, this.#home, sessionId, signal, record => {
      if (record === undefined) return (found = { kind: "unread" }), true;
      if (!isPermissionModeRecord("codex", record)) return false;
      const mode = permissionModeFromRecord("codex", record);
      const atMs = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
      found = mode !== "bypass" && mode !== "default" ? { kind: "unread" }
        : Number.isFinite(atMs) ? { kind: "mode", mode, atMs } : { kind: "mode", mode };
      return true;
    }, { rejectHeld: true });
    return found;
  }
  async #backfillMode(state: RolloutState, sessionId: string): Promise<LivePermissionMode | undefined> {
    let scanned: CodexModeRecord = { kind: "unread" };
    try { scanned = await this.#scanModeRecord(state.path, sessionId, AbortSignal.timeout(SESSION_READ_LIMIT_MS)); }
    catch (error: unknown) { this.#options.onDiagnostic?.("Codex permission mode backfill unreadable", error); }
    state.modeAtMs = scanned.kind === "mode" ? scanned.atMs : undefined;
    state.modeUnread = scanned.kind === "unread";
    return scanned.kind === "mode" ? scanned.mode : undefined;
  }

  /** One read of a session at a time: two that cross can hand out a turn that is over. */
  public async readLive(sessionId: string): Promise<LiveReading> {
    return await this.#locks.run(sessionId, async () => {
      const permissionMode = await this.#follow(sessionId);
      const state = this.#states.get(sessionId);
      const permissionModeState = state?.modeUnread === true ? { kind: "unread" as const } : state?.unfinished === true ? { kind: "unfinished" as const } : undefined;
      return { permissionMode, permissionModeAtMs: permissionMode === undefined ? undefined : state?.modeAtMs,
        ...(permissionModeState === undefined ? {} : { permissionModeState }), lastTurn: maskedTurn(state?.lastTurn, this.#openMask) };
    });
  }

  async #follow(sessionId: string): Promise<LivePermissionMode | undefined> {
    if (!/^[0-9a-f-]{36}$/iu.test(sessionId)) return undefined;
    const state = await this.#stateFor(sessionId);
    if (state === undefined) return undefined;
    const handle = await open(state.path, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return undefined;
      const identity = `${stat.dev}:${stat.ino}`;
      const previousAnchor = Buffer.alloc(Math.min(state.offset, 4096));
      const anchorStart = state.offset - previousAnchor.length;
      const anchorRead = await handle.read(previousAnchor, 0, previousAnchor.length, anchorStart);
      const anchor = createHash("sha256").update(previousAnchor.subarray(0, anchorRead.bytesRead)).digest("hex");
      const reset = state.identity !== identity || stat.size < state.offset || anchor !== state.anchor;
      const start = reset ? Math.max(0, stat.size - MAX_READ_BYTES) : state.offset;
      if (stat.size - start > MAX_READ_BYTES) {
        state.mode = undefined;
      }
      if (reset || stat.size - start > MAX_READ_BYTES) {
        state.modeAtMs = undefined;
        state.modeUnread = undefined;
        state.speed = undefined;
        state.launch = undefined;
        state.pending = undefined;
        state.asked = undefined;
        state.pendingAsked = undefined;
        state.lastTurn = undefined;
        state.workedAt = undefined;
      }
      const boundedStart = Math.max(start, stat.size - MAX_READ_BYTES);
      const buffer = Buffer.alloc(stat.size - boundedStart);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, boundedStart);
      const completeEnd = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
      let mode = reset ? undefined : state.mode;
      state.sawMode = false;
      if (completeEnd >= 0) {
        const lines = buffer.subarray(0, completeEnd).toString("utf8").split("\n");
        if (boundedStart > start || (reset && boundedStart > 0)) lines.shift();
        mode = followRecords(state, lines, mode);
        state.offset = boundedStart + completeEnd + 1;
      } else if (reset || boundedStart > start) {
        state.offset = boundedStart;
      }
      if ((reset || boundedStart > start) && boundedStart > 0 && !state.sawMode) mode = await this.#backfillMode(state, sessionId);
      const nextAnchor = Buffer.alloc(Math.min(state.offset, 4096));
      const nextAnchorRead = await handle.read(nextAnchor, 0, nextAnchor.length, state.offset - nextAnchor.length);
      state.anchor = createHash("sha256").update(nextAnchor.subarray(0, nextAnchorRead.bytesRead)).digest("hex");
      state.identity = identity;
      state.mode = mode;
      state.unfinished = state.offset < stat.size;
      this.#states.set(sessionId, state);
      return state.unfinished && mode !== "bypass" ? undefined : mode;
    } catch (error: unknown) {
      this.#states.delete(sessionId);
      throw error;
    } finally {
      await handle.close();
    }
  }

  async #stateFor(sessionId: string): Promise<RolloutState | undefined> {
    const cached = this.#states.get(sessionId);
    if (cached !== undefined) return cached;
    const path = await (this.#server === undefined ? codexSessionFile(this.#home, sessionId) : codexRolloutPath(this.#server, this.#home, sessionId));
    return path === undefined ? undefined : { path, identity: "", offset: 0, anchor: "", mode: undefined };
  }

  /** The newest answered turn's model and effort, from the records `read` has followed. */
  public launch(sessionId: string): RawLiveLaunch | undefined {
    return this.#states.get(sessionId)?.launch;
  }

  /** When the newest answered turn was asked, by the record's own time. */
  public asked(sessionId: string): number | undefined {
    return this.#states.get(sessionId)?.asked;
  }

  public retain(sessionIds: ReadonlySet<string>): void {
    for (const sessionId of this.#states.keys()) if (!sessionIds.has(sessionId)) this.#states.delete(sessionId);
  }
}

type PermissionReaderOptions = Readonly<{
  /** `processStartedAt` leaves out a mode an earlier process recorded; absent, the reader finds it. */
  readClaude: (sessionId: string, processStartedAt?: number) => Promise<LiveReading>;
  readClaudeSettingsBypass?: (argv: readonly string[], cwd: string) => Promise<SettingsBypass>;
  codex: CodexPermissionModeReader | undefined;
  /** The mode a Muse conversation's file last recorded; absent where Muse conversations are not read. */
  readMuse?: ((sessionId: string) => Promise<LivePermissionMode | undefined>) | undefined;
  /** The daemon's `pane.process_info` for a Gemini pane; without it Gemini lanes carry no live mode. */
  readGeminiProcessInfo?: (paneId: string) => Promise<unknown>;
  onDiagnostic: (message: string, error?: unknown) => void;
}>;

// The same argv reading the sidecar's Gemini restart check gets from pane.processes, on the harness the launch readback uses.
async function readGeminiMode(readProcessInfo: (paneId: string) => Promise<unknown>, paneId: string): Promise<LivePermissionMode | undefined> {
  const processInfo = await readProcessInfo(paneId);
  const pid = agentProcessId(processInfo);
  const record = object(processInfo);
  // agy, agy.exe and the launch marker link all end in agy; any other leader is not the Gemini harness.
  const leaderIsAgy = ["agy", "agy.exe"].includes(win32.basename(harnessArgv(processInfo)?.[0] ?? ""));
  return pid === undefined || record === undefined || !leaderIsAgy ? undefined : geminiProcessPermissionMode(paneProcessInfoFrom(record), pid);
}

function codexProcess(agent: RawAgentSnapshot, processes: ProcessReadings): ProcessReading | undefined {
  const session = agent.agent_session;
  return session?.agent === "codex" && session.kind === "id" ? processes(agent.terminal_id) : undefined;
}

function withCodexLaunch(agent: RawAgentSnapshot, codex: CodexPermissionModeReader | undefined, reading: ProcessReading | undefined): RawAgentSnapshot {
  const session = agent.agent_session;
  const launch = agent.agent === "codex" && session?.kind === "id" ? codex?.launch(session.value) : undefined;
  const speed = reading !== undefined && session !== null && session !== undefined && reading.listedSession === session.value
    ? codex?.speed(session.value, reading.process.startedAtMs) : undefined;
  return { ...agent, ...(speed === undefined ? {} : { codex_speed: speed }),
    ...(launch === undefined ? {} : { live_launch: { ...launch, ...(agent.live_launch?.switching === true ? { switching: true as const } : {}) } }) };
}

function codexRowMode(agent: RawAgentSnapshot, found: LiveReading | undefined, reading: ProcessReading | undefined): LivePermissionMode | undefined {
  const session = agent.agent_session;
  if (session?.kind !== "id") return undefined;
  const state = found?.permissionModeState ?? { kind: "complete" as const };
  const record: CodexModeRecord = found?.permissionMode === "bypass" || found?.permissionMode === "default"
    ? { kind: "mode", mode: found.permissionMode, ...(found.permissionModeAtMs === undefined ? {} : { atMs: found.permissionModeAtMs }) }
    : { kind: "none" };
  const mode = reading === undefined || reading.listedSession !== session.value
    ? (record.kind === "mode" && record.mode === "bypass" ? "bypass" : undefined)
    : codexProcessPermissionMode({ record, argv: reading.argv, sessionId: session.value, startedAtMs: reading.process.startedAtMs });
  switch (state.kind) {
    case "complete": return mode;
    case "unfinished": return mode === "bypass" ? "bypass" : undefined;
    case "unread": return undefined;
  }
}

function withReading(agent: RawAgentSnapshot, found: LiveReading | undefined, reading: ProcessReading | undefined): RawAgentSnapshot {
  const mode = agent.agent === "codex" ? codexRowMode(agent, found, reading) : found?.permissionMode;
  return {
    ...agent,
    ...(mode === undefined ? {} : { live_permission_mode: mode }),
    ...(found?.lastTurn === undefined ? {} : { last_turn: found.lastTurn }),
  };
}

export class LivePermissionModeReader {
  readonly #options: PermissionReaderOptions;
  readonly #readings = new Map<string, LiveReading>();
  readonly #reportedCodes = new Set<string>();
  /** How many lists showed each agent working, so that a read begun before one hands out no turn. */
  readonly #worked = new Map<string, number>();
  /** Each pane's reading key in the newest list, for a status event, which names only the pane. */
  #paneKeys = new Map<string, string>();
  readonly #pending = new Map<string, Promise<void>>();
  readonly #inFlight = new Set<Promise<void>>();

  public constructor(options: PermissionReaderOptions) { this.#options = options; }

  public get readsMuse(): boolean { return this.#options.readMuse !== undefined; }

  public apply(event: RawFeedEvent, processes: ProcessReadings = () => undefined): RawFeedEvent {
    // A turn can begin and end between two lists, so only this event shows it.
    if (event.event === "pane.agent_status_changed" && event.data.agent_status === "working") {
      const key = this.#paneKeys.get(event.data.pane_id);
      if (key !== undefined) this.#dropTurn(key);
    }
    if (event.event !== "agent.list") return event;
    this.#paneKeys = new Map();
    const keys = new Set<string>();
    const codexSessions = new Set<string>();
    const { codex } = this.#options;
    const agents = event.agents.map((agent): RawAgentSnapshot => {
      const { live_permission_mode: previousMode, last_turn: previousTurn, ...withoutReading } = agent;
      void previousMode;
      void previousTurn;
      // Once a switch is starting or stopped, drop the old process's reading so it never returns.
      if (agent.agent_switch?.state === "starting" || agent.agent_switch?.state === "stopped") return withoutReading;
      const session = agent.agent_session;
      const readGemini = this.#options.readGeminiProcessInfo;
      const { readMuse } = this.#options;
      let key: string;
      let read: () => Promise<LiveReading>;
      if (supportedAgentKindFor(agent.agent) === "gemini" && readGemini !== undefined) {
        key = `gemini:${agent.pane_id}:${agent.terminal_id}:${session?.kind === "id" ? session.value : ""}`;
        read = async () => ({ permissionMode: await readGeminiMode(readGemini, agent.pane_id) });
      } else if (supportedAgentKindFor(agent.agent) === "muse" && readMuse !== undefined && session?.kind === "id") {
        key = `muse:${session.value}`;
        read = async () => ({ permissionMode: await readMuse(session.value) });
      } else if ((agent.agent === "claude" || (agent.agent === "codex" && codex !== undefined)) && session?.kind === "id" && session.agent === agent.agent) {
        key = `${agent.agent}:${session.value}`;
        if (agent.agent === "codex") codexSessions.add(session.value);
        read = agent.agent === "claude" || codex === undefined ? () => this.#options.readClaude(session.value)
          : async () => await codex.readLive(session.value);
      } else {
        return withoutReading;
      }
      keys.add(key);
      this.#paneKeys.set(agent.pane_id, key);
      const working = agent.agent_status === "working";
      if (working) this.#dropTurn(key);
      this.#startReading(key, read, working);
      const process = codexProcess(agent, processes);
      return withReading(withCodexLaunch(withoutReading, codex, process), this.#readings.get(key), process);
    });
    for (const key of this.#readings.keys()) if (!keys.has(key)) this.#readings.delete(key);
    for (const key of this.#pending.keys()) if (!keys.has(key)) this.#pending.delete(key);
    for (const key of this.#worked.keys()) if (!keys.has(key)) this.#worked.delete(key);
    this.#options.codex?.retain(codexSessions);
    return { ...event, agents };
  }

  /** The session's last ended turn, read from its file now rather than from the newest list. */
  public async readTurn(kind: "claude" | "codex", sessionId: string): Promise<LastTurn | undefined> {
    if (kind === "claude") return (await this.#options.readClaude(sessionId)).lastTurn;
    return (await this.#options.codex?.readLive(sessionId))?.lastTurn;
  }

  // A turn that began takes the last end away at once, before the file shows it.
  #dropTurn(key: string): void {
    this.#worked.set(key, (this.#worked.get(key) ?? 0) + 1);
    const held = this.#readings.get(key);
    if (held !== undefined) this.#readings.set(key, { ...held, lastTurn: undefined });
  }

  #startReading(key: string, read: () => Promise<LiveReading>, working: boolean): void {
    if (this.#pending.has(key)) return;
    const seen = this.#worked.get(key);
    // Settles only its own key: a lane that left and returned has a newer read in flight.
    const reading: Promise<void> = read().then((found) => {
      if (this.#pending.get(key) !== reading) return;
      const stale = working || this.#worked.get(key) !== seen;
      this.#readings.set(key, stale ? { ...found, lastTurn: undefined } : found);
      this.#reportUnknownCode(found.lastTurn);
    }, (error: unknown) => {
      if (this.#pending.get(key) === reading) this.#readings.delete(key);
      this.#options.onDiagnostic("Live permission mode unreadable", error);
    }).finally(() => {
      if (this.#pending.get(key) === reading) this.#pending.delete(key);
      this.#inFlight.delete(reading);
    });
    this.#pending.set(key, reading);
    this.#inFlight.add(reading);
  }

  #reportUnknownCode(turn: LastTurn | undefined): void {
    const code = turn?.error?.code;
    if (code === undefined || isKnownErrorCode(code) || this.#reportedCodes.has(code)) return;
    this.#reportedCodes.add(code);
    this.#options.onDiagnostic(`Last turn ended with an unknown error code, taken as not curable: ${code}`);
  }

  public async settled(): Promise<void> { await Promise.all(this.#inFlight); }

  /** Read now, for a caller that cannot wait for a list. */
  public async claude(sessionId: string, processStartedAt?: number): Promise<LivePermissionMode | undefined> {
    return (await this.#options.readClaude(sessionId, processStartedAt)).permissionMode;
  }

  /** Throws where the session's file does not read. */
  public async codex(sessionId: string): Promise<CodexModeRecord | undefined> {
    return await this.#options.codex?.readFresh(sessionId);
  }

  public async codexSpeed(sessionId: string, sinceMs: number): Promise<CodexSpeed | undefined> {
    return await this.#options.codex?.readSpeed(sessionId, sinceMs);
  }

  public async muse(sessionId: string): Promise<LivePermissionMode | undefined> {
    return await this.#options.readMuse?.(sessionId);
  }

  public async claudeSettingsBypass(argv: readonly string[], cwd: string): Promise<SettingsBypass> {
    return await this.#options.readClaudeSettingsBypass?.(argv, cwd) ?? "unread";
  }
}
