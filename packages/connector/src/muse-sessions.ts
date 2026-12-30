import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { DaemonFeedSource, RawFeedEvent } from "@cairn/contract/fleet";
import { isResumeSessionId } from "@cairn/contract";
import { HerdrDaemonClient } from "@cairn/herdr-client";

import { isProcessAlive } from "./claude-session-status.ts";
import { processSubtree, readHeldConversations, readProcessParents, type GeminiLockOptions, type WindowsMuseLock } from "./gemini-lock.ts";
import { GeminiSessionSync } from "./gemini-session-sync.ts";
import { resolveMuseHome } from "./muse-session-launch.ts";
import { withMuseSession, type MuseSessionState } from "./muse-session-stamp.ts";
import { paneProcessInfoFrom } from "./process-capture.ts";
import { windowsMuseIdentity, type ProcessTableRow } from "./process-table-rows.ts";

const MUSE_PROGRAM = /^muse-bin-/u;
const WINDOWS_MUSE_ANSWER_AGE_MS = 10_000;

/** Where Muse keeps one registry file per conversation, held open by the muse-bin that is in it. */
export function museConversations(dataHome?: string):
  NonNullable<GeminiLockOptions["conversations"]> {
  return { folder: join(museHome(dataHome), "runtime", "muse", "sessions"), ending: ".json", program: MUSE_PROGRAM };
}

function museHome(dataHome: string | undefined): string {
  return resolveMuseHome(dataHome === undefined ? process.env : { XDG_DATA_HOME: dataHome }, homedir());
}

type MuseProcess = Readonly<{ terminalId: string; pid: number; startedAtMs: number }>;
type ProvenMuseLock = Extract<WindowsMuseLock, { kind: "bound" | "none" }>;
type MuseActionReading = { kind: "unreadable" } | { kind: "observed"; at: number };

/**
 * Which conversation each terminal's Muse holds. Herdr ignores a Muse report, so the connector keeps
 * it and adds it to Herdr's answers. What the connector asks for itself is the truth of now, what the
 * host is shown is the last proven one, so a swap is never an agent that left.
 */
export class MuseSessions {
  private readonly entries = new Map<string,
    (MuseProcess & Readonly<{ kind: "bound"; conversation: string; holderPids: readonly number[] }>) | { kind: "none" }>();
  private readonly fronts = new Map<string, MuseProcess>();
  private readonly windows = new Map<string, MuseProcess & { lock: ProvenMuseLock; action: MuseActionReading }>();
  private readonly folder: string;
  private readonly isAlive: (pid: number) => boolean;
  public readonly platform: NodeJS.Platform;
  public readonly clock: () => number;
  private socket: string | undefined;
  private unreadSaid = false;
  /** The connector's diagnostics, set where its sync is made. */
  public diagnose: (message: string, error: unknown) => void = () => undefined;

  public constructor(isAlive: (pid: number) => boolean = isProcessAlive, dataHome?: string,
    platform: NodeJS.Platform = "darwin", clock: () => number = () => performance.now()) {
    this.isAlive = isAlive;
    this.platform = platform;
    this.clock = clock;
    this.folder = museConversations(dataHome).folder;
  }

  public folderStamp(): string {
    try {
      return String(statSync(this.folder, { throwIfNoEntry: false })?.mtimeMs ?? 0);
    } catch (error: unknown) {
      // The sync asks this outside its own catch, where a throw would drop the feed's list.
      this.reportUnread(error);
      return "0";
    }
  }

  /** The Muse in front of the pane. Any other pair for that terminal is over. True when one ended. */
  public front(paneId: string, terminalId: string, pid: number | undefined, startedAtMs: number | undefined): boolean {
    if (pid === undefined || startedAtMs === undefined) this.fronts.delete(paneId);
    else this.fronts.set(paneId, { terminalId, pid, startedAtMs });
    const entry = this.entries.get(terminalId);
    // Another process number is proof enough; a start time that cannot be read ends nothing by itself.
    if (entry?.kind !== "bound" || (entry.pid === pid && (startedAtMs === undefined || entry.startedAtMs === startedAtMs))) return false;
    this.entries.set(terminalId, { kind: "none" });
    return true;
  }

  public report(paneId: string, conversation: string, holderPids?: readonly number[]): void {
    const front = this.fronts.get(paneId);
    if (front !== undefined) this.entries.set(front.terminalId, { ...front, kind: "bound", conversation, holderPids: holderPids ?? [front.pid] });
  }

  /** A terminal that lists no Muse has none left in front. */
  public listed(terminals: ReadonlySet<string>): void {
    for (const terminalId of this.entries.keys()) if (!terminals.has(terminalId)) this.entries.delete(terminalId);
    for (const [paneId, front] of this.fronts) if (!terminals.has(front.terminalId)) this.fronts.delete(paneId);
    for (const terminalId of this.windows.keys()) if (!terminals.has(terminalId)) this.windows.delete(terminalId);
  }

  public matchesWindows(pane: MuseProcess, lock: ProvenMuseLock): boolean {
    const last = this.windows.get(pane.terminalId);
    if (last?.pid !== pane.pid || last.startedAtMs !== pane.startedAtMs) return false;
    if (lock.kind === "none") return last.lock.kind === "none";
    return last.action.kind === "observed" && last.lock.kind === "bound" && last.lock.conversation === lock.conversation;
  }

  public reportWindows(pane: MuseProcess, lock: ProvenMuseLock, observedAt: number): boolean {
    const changed = !this.matchesWindows(pane, lock);
    this.windows.set(pane.terminalId, { ...pane, lock, action: { kind: "observed", at: observedAt } });
    return changed;
  }

  public withdrawWindows(terminalId: string): void {
    const last = this.windows.get(terminalId);
    if (last !== undefined) last.action = { kind: "unreadable" };
  }

  public resetWindowsFeed(): void {
    this.windows.clear();
  }

  /** The last proven conversation, for the host. */
  public conversation(terminalId: string): string | undefined {
    const displayed = this.displayed(terminalId);
    return displayed.kind === "bound" ? displayed.conversation : undefined;
  }

  /** The conversation while Muse's file for it still names this process; a swap removes the file. */
  private current(terminalId: string): MuseSessionState {
    if (this.platform === "win32") {
      const last = this.windows.get(terminalId);
      if (last !== undefined && !this.isAlive(last.pid)) return this.displayed(terminalId);
      return last?.action.kind === "observed" && this.clock() - last.action.at <= WINDOWS_MUSE_ANSWER_AGE_MS
        ? last.lock : { kind: "unproven" };
    }
    const entry = this.entries.get(terminalId);
    if (entry === undefined) return { kind: "unproven" };
    if (entry.kind === "none" || !this.isAlive(entry.pid)) return { kind: "none" };
    const path = join(this.folder, `${entry.conversation}.json`);
    try {
      // No file is the normal answer after a swap.
      if (statSync(path, { throwIfNoEntry: false }) === undefined) return { kind: "unproven" };
      const file = JSON.parse(readFileSync(path, "utf8")) as { process_generation_hint?: unknown };
      return entry.holderPids.some((pid) => file.process_generation_hint === `pid=${pid}` && this.isAlive(pid))
        ? entry : { kind: "unproven" };
    } catch (error: unknown) {
      this.reportUnread(error);
      return { kind: "unproven" };
    }
  }

  private displayed(terminalId: string): MuseSessionState {
    if (this.platform === "win32") {
      const last = this.windows.get(terminalId);
      if (last === undefined) return { kind: "unproven" };
      if (this.isAlive(last.pid) || last.lock.kind === "none") return last.lock;
      const lock = { kind: "none", startedAtMs: last.startedAtMs } as const;
      this.windows.set(terminalId, { ...last, lock, action: { kind: "unreadable" } });
      return lock;
    }
    const entry = this.entries.get(terminalId);
    if (entry === undefined) return { kind: "unproven" };
    if (entry.kind === "none" || this.isAlive(entry.pid)) return entry;
    const none = { kind: "none" } as const;
    this.entries.set(terminalId, none);
    return none;
  }

  private reportUnread(error: unknown): void {
    if (this.unreadSaid) return;
    this.unreadSaid = true;
    this.diagnose("A Muse conversation file could not be read.", error);
  }

  /** Another Herdr, known by its socket, numbers its terminals afresh. An unread socket changes nothing. */
  public herdr(socket: string | undefined): void {
    if (socket === undefined) return;
    if (this.socket !== undefined && this.socket !== socket) {
      this.entries.clear();
      this.fronts.clear();
      this.unreadSaid = false;
    }
    this.socket = socket;
  }

  private stamp<Row>(row: Row, stateFor = (terminalId: string) => this.displayed(terminalId)): Row {
    return withMuseSession(row as never, stateFor) as Row;
  }

  /** The one place an answer of Herdr's gains the conversation. */
  public answer<Result>(method: string, result: Result): Result {
    const body = result as Record<string, unknown>;
    const now = (terminalId: string) => this.current(terminalId);
    if (method === "agent.list" && Array.isArray(body.agents)) return { ...body, agents: (body.agents as unknown[]).map((row) => this.stamp(row, now)) } as Result;
    if (method === "agent.get" && body.agent !== undefined) return { ...body, agent: this.stamp(body.agent, now) } as Result;
    if (method === "pane.get" && body.pane !== undefined) return { ...body, pane: this.stamp(body.pane, now) } as Result;
    return result;
  }

  /** A list the host is shown: a row without a conversation gets the last proven one. */
  public shown(event: RawFeedEvent): RawFeedEvent {
    return event.event === "agent.list" ? { ...event, agents: event.agents.map((row) => this.stamp(row)) } : event;
  }

  public tapFeed(source: DaemonFeedSource): DaemonFeedSource {
    return {
      nodeId: source.nodeId,
      ...(source.heartbeatIntervalMs === undefined ? {} : { heartbeatIntervalMs: source.heartbeatIntervalMs }),
      ...(source.refresh === undefined ? {} : { refresh: source.refresh.bind(source) }),
      subscribe: (listener, lifecycle) => source.subscribe((event) => { listener(this.shown(event)); }, lifecycle),
    };
  }
}

/** The muse-bin in front of the pane, which is not always its group's leader. */
export async function museInFront(processInfo: unknown, options: GeminiLockOptions): Promise<number | undefined> {
  const processes = (processInfo as { foreground_processes?: unknown } | undefined)?.foreground_processes;
  if (!Array.isArray(processes) || processes.some((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return true;
    const { argv, pid } = entry as { argv?: unknown; pid?: unknown };
    return !Array.isArray(argv) || typeof argv[0] !== "string"
      || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0;
  })) {
    throw new Error("Unreadable pane processes");
  }
  const pids = new Set<number>(processes.flatMap((entry: { pid?: unknown; argv?: unknown }) => {
    const program: unknown = Array.isArray(entry?.argv) ? entry.argv[0] : undefined;
    return typeof program === "string" && MUSE_PROGRAM.test(basename(program)) && typeof entry.pid === "number"
      ? [entry.pid] : [];
  }));
  if (pids.size <= 1) return pids.values().next().value;
  const parents = await readProcessParents(options);
  for (const pid of pids) {
    const subtree = new Set(processSubtree(pid, parents));
    if ([...pids].every((foreground) => subtree.has(foreground))) return pid;
  }
  throw new Error("Two Muse processes are in front");
}

type MuseBackOptions = GeminiLockOptions & Readonly<{ dataHome?: string; endpoint?: string }>;

type ForegroundProcess = Readonly<{ pid: number; argv: readonly string[] }>;

function usesMuseGateway(argv: readonly string[], expected: string | undefined): boolean {
  const endpoints = argv.flatMap((arg, index) => arg === "--base-url" ? [argv[index + 1]] : []);
  if (endpoints.length !== 1 || endpoints[0] === undefined) return false;
  const endpoint = new URL(endpoints[0]);
  return endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1" && endpoint.port !== ""
    && endpoint.pathname === "/v1" && endpoint.username === "" && endpoint.password === ""
    && endpoint.search === "" && endpoint.hash === "" && endpoint.href === endpoints[0]
    && (expected === undefined || endpoint.href === expected);
}

/** The conversation held in this pane. False means no matching Muse, undefined means unreadable. */
export async function museBack(processInfo: unknown, options: MuseBackOptions = {}): Promise<string | false | undefined> {
  const held = await museBackProcess(processInfo, options);
  return typeof held === "object" ? held.sessionId : held;
}

export type MuseConversationProcess = Readonly<{ sessionId: string; pid: number }>;

export async function museBackProcess(processInfo: unknown, options: MuseBackOptions = {}): Promise<MuseConversationProcess | false | undefined> {
  const conversations = museConversations(options.dataHome);
  const lock = { ...options, conversations, includeDescendants: true };
  try {
    const pid = await museInFront(processInfo, lock);
    options.signal?.throwIfAborted();
    if (pid === undefined) return false;
    const { foreground_processes: processes } = processInfo as { foreground_processes: readonly ForegroundProcess[] };
    const front = processes.find((entry) => entry.pid === pid);
    if (front === undefined || !usesMuseGateway(front.argv, options.endpoint)) return false;
    const held = (await readHeldConversations([pid], lock)).get(pid);
    options.signal?.throwIfAborted();
    if (held === "none") return false;
    if (typeof held !== "object" || held.holderPids === undefined || !isResumeSessionId(held.conversation)) return undefined;
    const filePath = join(conversations.folder, `${held.conversation}${conversations.ending}`);
    const record = JSON.parse(await readFile(filePath, { encoding: "utf8", signal: options.signal })) as { process_generation_hint?: unknown };
    return held.holderPids.some((holder) => record.process_generation_hint === `pid=${holder}`)
      ? { sessionId: held.conversation, pid } : undefined;
  } catch (error: unknown) {
    options.onDiagnostic?.("Muse conversation not confirmed.", error);
    return undefined;
  }
}

export interface MuseSessionSyncOptions {
  /** A read of Herdr through the client that answers with this map. */
  readonly read: (method: string, params: Readonly<Record<string, string>>, expected: string) => Promise<Record<string, unknown>>;
  readonly startedAt: (pid: number) => Promise<number | undefined>;
  readonly refresh: () => void;
  readonly onDiagnostic: (message: string, error?: unknown) => void;
  readonly dataHome?: string;
  readonly lsofPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly procRoot?: string;
  readonly windowsTable?: (signal?: AbortSignal) => Promise<readonly ProcessTableRow[]>;
  readonly windowsReader?: GeminiLockOptions["windowsReader"];
}

/** Gemini's sync for Muse: the same readings, with the report going to the connector's own map. */
export function createMuseSessionSync(muse: MuseSessions, options: MuseSessionSyncOptions): GeminiSessionSync {
  const conversations = museConversations(options.dataHome);
  const lockOptions = { conversations, includeDescendants: true,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.procRoot === undefined ? {} : { procRoot: options.procRoot }),
  };
  muse.diagnose = options.onDiagnostic;
  const windows = (options.platform ?? muse.platform) === "win32" && options.windowsTable !== undefined ? options.windowsTable : undefined;
  const foregroundWindows = async (paneId: string, rows: readonly ProcessTableRow[]) => {
    const pane = (await options.read("pane.get", { pane_id: paneId }, "pane_info")).pane as Record<string, unknown> | undefined;
    const info = (await options.read("pane.process_info", { pane_id: paneId }, "pane_process_info")).process_info;
    if (typeof info !== "object" || info === null) throw new Error("Unreadable Muse pane processes");
    const { shellPid } = paneProcessInfoFrom(info as Record<string, unknown>);
    if (shellPid === undefined || typeof pane?.terminal_id !== "string" || typeof pane.workspace_id !== "string") {
      throw new Error("Unreadable Muse pane");
    }
    const identity = windowsMuseIdentity(rows, shellPid);
    if (identity === undefined || identity.kind !== "identified") return undefined;
    return { paneId, terminalId: pane.terminal_id, workspaceId: pane.workspace_id,
      session: muse.conversation(pane.terminal_id), pid: identity.pid, startedAtMs: identity.startedAtMs, info };
  };
  const sync = new GeminiSessionSync({
    label: "Muse",
    foreground: async (paneId) => {
      if (windows !== undefined) {
        const pane = await foregroundWindows(paneId, await windows());
        return pane !== undefined && await options.startedAt(pane.pid) === pane.startedAtMs ? pane : undefined;
      }
      const pane = (await options.read("pane.get", { pane_id: paneId }, "pane_info")).pane as Record<string, unknown> | undefined;
      const info = (await options.read("pane.process_info", { pane_id: paneId }, "pane_process_info")).process_info;
      const pid = await museInFront(info, lockOptions);
      if (typeof pane?.terminal_id !== "string" || typeof pane.workspace_id !== "string") {
        if (pid === undefined) return undefined;
        throw new Error("Unreadable pane");
      }
      const startedAtMs = pid === undefined ? undefined : await options.startedAt(pid);
      if (muse.front(paneId, pane.terminal_id, pid, startedAtMs)) options.refresh();
      if (pid === undefined) return undefined;
      if (startedAtMs === undefined) throw new Error("Unreadable Muse process start");
      return { terminalId: pane.terminal_id, workspaceId: pane.workspace_id, session: muse.conversation(pane.terminal_id),
        pid, startedAtMs, info };
    },
    readHeld: (pids, onDiagnostic) => readHeldConversations(pids, { ...lockOptions, onDiagnostic,
      ...(options.lsofPath === undefined ? {} : { lsofPath: options.lsofPath }) }),
    ...(windows === undefined ? { readAgain: (agent) => agent.session === undefined } : {
      windowsMuse: {
        read: async (agents, signal, onDiagnostic) => {
          const rows = await windows(signal);
          if (signal.aborted) return [];
          const observations = await Promise.all(agents.map(async agent => {
            try {
              const pane = await foregroundWindows(agent.paneId, rows);
              return pane?.terminalId === agent.terminalId ? { pane, kind: "ready" as const }
                : { pane: agent, kind: "unreadable" as const };
            } catch (error: unknown) {
              onDiagnostic(`Muse pane ${agent.paneId}: processes not read.`, error);
              return { pane: agent, kind: "unreadable" as const };
            }
          }));
          const pids = observations.flatMap(observation => observation.kind === "ready" ? [observation.pane.pid] : []);
          const locks = await readHeldConversations(pids, { platform: "win32",
            windowsMuse: { home: museHome(options.dataHome), rows, refreshRows: () => windows(signal) },
            onDiagnostic, signal,
            ...(options.windowsReader === undefined ? {} : { windowsReader: options.windowsReader }) });
          const unreadable = { kind: "unreadable", reason: "other" } as const;
          return observations.map(observation => observation.kind === "unreadable" ? { pane: observation.pane, lock: unreadable }
            : { pane: observation.pane, lock: locks.get(observation.pane.pid) ?? unreadable });
        },
        matches: (pane, lock) => muse.matchesWindows(pane, lock),
        withdraw: terminalId => muse.withdrawWindows(terminalId),
        publish: (pane, lock, observedAt) => muse.reportWindows(pane, lock, observedAt),
        clock: muse.clock,
      },
    }),
    // Muse has no list of saved conversations, no route to record and no name that a report drops.
    saved: () => ({ has: () => true }),
    record: () => Promise.resolve(true),
    report: (paneId, conversation, holderPids) => {
      muse.report(paneId, conversation, holderPids);
      return Promise.resolve();
    },
    listedName: () => Promise.resolve(undefined),
    rename: () => Promise.resolve(),
    refresh: options.refresh,
    ...(windows === undefined ? { folderStamp: () => muse.folderStamp() } : {}),
    onDiagnostic: options.onDiagnostic,
  });
  return sync;
}

/** Supported wherever Herdr pane processes and Muse's open registry files can be read together. */
export function hasMuseProofReader(platform: NodeJS.Platform): boolean {
  return platform === "darwin";
}

/** The connector's Herdr client, answering with each Muse row's conversation. */
export class MuseDaemonClient extends HerdrDaemonClient {
  private readonly muse: MuseSessions;

  public constructor(options: ConstructorParameters<typeof HerdrDaemonClient>[0], muse: MuseSessions) {
    super(options);
    this.muse = muse;
  }

  public override async request(...call: Parameters<HerdrDaemonClient["request"]>): ReturnType<HerdrDaemonClient["request"]> {
    return this.muse.answer(call[1], await this.requestRaw(...call));
  }

  public requestRaw(...call: Parameters<HerdrDaemonClient["request"]>): ReturnType<HerdrDaemonClient["request"]> {
    return super.request(...call);
  }
}
