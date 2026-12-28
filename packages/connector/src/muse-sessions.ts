import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { DaemonFeedSource } from "@cairn/contract/fleet";
import { HerdrDaemonClient } from "@cairn/herdr-client";

import { isProcessAlive } from "./claude-session-status.ts";
import { readHeldConversations, type GeminiLockOptions, type HeldConversation } from "./gemini-lock.ts";
import { GeminiSessionSync } from "./gemini-session-sync.ts";
import { withMuseSession } from "./muse-session-stamp.ts";

/** Where Muse keeps one registry file per conversation, held open by the muse-bin that is in it. */
export function museConversations(dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")):
  NonNullable<GeminiLockOptions["conversations"]> {
  return { folder: join(dataHome, "muse", "runtime", "muse", "sessions"), ending: ".json", program: /^muse-bin-/u };
}

type MuseProcess = Readonly<{ terminalId: string; pid: number; startedAtMs: number }>;

/**
 * Which conversation each terminal's Muse holds. Herdr ignores a Muse report, so the connector keeps
 * it and adds it to Herdr's answers. A row carries one only while the last finished reading proves it
 * for the Muse in front. Every new Muse and every swap moves the sessions folder's time, so an entry
 * read under an older time waits for the next reading.
 */
export class MuseSessions {
  private readonly entries = new Map<string, MuseProcess & Readonly<{ conversation: string; readAt: string }>>();
  private readonly fronts = new Map<string, MuseProcess>();
  private readonly folder: string;
  private readonly isAlive: (pid: number) => boolean;
  private readAt = "";
  private socket: string | undefined;

  public constructor(isAlive: (pid: number) => boolean = isProcessAlive, dataHome?: string) {
    this.isAlive = isAlive;
    this.folder = museConversations(dataHome).folder;
  }

  public folderStamp(): string {
    return String(statSync(this.folder, { throwIfNoEntry: false })?.mtimeMs ?? 0);
  }

  /** The Muse in front of the pane. Any other pair for that terminal is over. True when one ended. */
  public front(paneId: string, terminalId: string, pid: number | undefined, startedAtMs: number | undefined): boolean {
    if (pid === undefined || startedAtMs === undefined) this.fronts.delete(paneId);
    else this.fronts.set(paneId, { terminalId, pid, startedAtMs });
    const entry = this.entries.get(terminalId);
    // Another process number is proof enough; a start time that cannot be read ends nothing by itself.
    if (entry === undefined || (entry.pid === pid && (startedAtMs === undefined || entry.startedAtMs === startedAtMs))) return false;
    this.entries.delete(terminalId);
    return true;
  }

  /** Before the held files are read, so a change during the reading makes its answer old. */
  public reading(): void {
    this.readAt = this.folderStamp();
  }

  /** A finished reading ends whatever it does not prove. */
  public read(pid: number, held: HeldConversation): void {
    for (const [terminalId, entry] of this.entries) {
      if (entry.pid === pid && (typeof held === "string" || held.conversation !== entry.conversation)) {
        this.entries.delete(terminalId);
      }
    }
  }

  public report(paneId: string, conversation: string): void {
    const front = this.fronts.get(paneId);
    if (front !== undefined) this.entries.set(front.terminalId, { ...front, conversation, readAt: this.readAt });
  }

  /** A terminal that lists no Muse has none left in front. */
  public listed(terminals: ReadonlySet<string>): void {
    for (const terminalId of this.entries.keys()) if (!terminals.has(terminalId)) this.entries.delete(terminalId);
    for (const [paneId, front] of this.fronts) if (!terminals.has(front.terminalId)) this.fronts.delete(paneId);
  }

  public conversation(terminalId: string): string | undefined {
    const entry = this.entries.get(terminalId);
    if (entry === undefined || entry.readAt !== this.folderStamp() || !this.isAlive(entry.pid)) return undefined;
    return entry.conversation;
  }

  /** Another Herdr, known by its socket, numbers its terminals afresh. An unread socket changes nothing. */
  public herdr(socket: string | undefined): void {
    if (socket === undefined) return;
    if (this.socket !== undefined && this.socket !== socket) this.entries.clear();
    this.socket = socket;
  }

  private stamp<Row>(row: Row): Row {
    return withMuseSession(row as never, (terminalId) => this.conversation(terminalId)) as Row;
  }

  /** The one place an answer of Herdr's gains the conversation. */
  public answer<Result>(method: string, result: Result): Result {
    const body = result as Record<string, unknown>;
    if (method === "agent.list" && Array.isArray(body.agents)) return { ...body, agents: (body.agents as unknown[]).map((row) => this.stamp(row)) } as Result;
    if (method === "agent.get" && body.agent !== undefined) return { ...body, agent: this.stamp(body.agent) } as Result;
    if (method === "pane.get" && body.pane !== undefined) return { ...body, pane: this.stamp(body.pane) } as Result;
    return result;
  }

  public tapFeed(source: DaemonFeedSource): DaemonFeedSource {
    return {
      nodeId: source.nodeId,
      ...(source.heartbeatIntervalMs === undefined ? {} : { heartbeatIntervalMs: source.heartbeatIntervalMs }),
      ...(source.refresh === undefined ? {} : { refresh: source.refresh.bind(source) }),
      subscribe: (listener, lifecycle) => source.subscribe((event) => {
        listener(event.event === "agent.list" ? { ...event, agents: event.agents.map((row) => this.stamp(row)) } : event);
      }, lifecycle),
    };
  }
}

/** The muse-bin in front of the pane, which is not always its group's leader. */
function museInFront(processInfo: unknown): number | undefined {
  const processes = (processInfo as { foreground_processes?: unknown } | undefined)?.foreground_processes;
  if (!Array.isArray(processes)) throw new Error("Unreadable pane processes");
  const [pid, second] = processes.flatMap((entry: { pid?: unknown; argv?: unknown }) => {
    const program: unknown = Array.isArray(entry?.argv) ? entry.argv[0] : undefined;
    return typeof program === "string" && museConversations("").program.test(basename(program)) && typeof entry.pid === "number"
      ? [entry.pid] : [];
  });
  if (second !== undefined) throw new Error("Two Muse processes are in front");
  return pid;
}

export interface MuseSessionSyncOptions {
  /** A read of Herdr through the client that answers with this map. */
  readonly read: (method: string, params: Readonly<Record<string, string>>, expected: string) => Promise<Record<string, unknown>>;
  readonly startedAt: (pid: number) => Promise<number | undefined>;
  readonly refresh: () => void;
  readonly onDiagnostic: (message: string, error?: unknown) => void;
  readonly dataHome?: string;
  readonly lsofPath?: string;
}

/** Gemini's sync for Muse: the same readings, with the report going to the connector's own map. */
export function createMuseSessionSync(muse: MuseSessions, options: MuseSessionSyncOptions): GeminiSessionSync {
  const conversations = museConversations(options.dataHome);
  const sync = new GeminiSessionSync({
    label: "Muse",
    foreground: async (paneId) => {
      const pane = (await options.read("pane.get", { pane_id: paneId }, "pane_info")).pane as Record<string, unknown> | undefined;
      const info = (await options.read("pane.process_info", { pane_id: paneId }, "pane_process_info")).process_info;
      const pid = museInFront(info);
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
    readHeld: async (pids, onDiagnostic) => {
      muse.reading();
      const held = await readHeldConversations(pids, { conversations, onDiagnostic,
        ...(options.lsofPath === undefined ? {} : { lsofPath: options.lsofPath }) });
      for (const [pid, conversation] of held) muse.read(pid, conversation);
      return held;
    },
    // Muse has no list of saved conversations, no route to record and no name that a report drops.
    saved: () => ({ has: () => true }),
    record: () => Promise.resolve(true),
    report: (paneId, conversation) => {
      muse.report(paneId, conversation);
      return Promise.resolve();
    },
    listedName: () => Promise.resolve(undefined),
    rename: () => Promise.resolve(),
    refresh: options.refresh,
    folderStamp: () => muse.folderStamp(),
    onDiagnostic: options.onDiagnostic,
  });
  return sync;
}

/** The connector's Herdr client, answering with each Muse row's conversation. */
export class MuseDaemonClient extends HerdrDaemonClient {
  private readonly muse: MuseSessions;

  public constructor(options: ConstructorParameters<typeof HerdrDaemonClient>[0], muse: MuseSessions) {
    super(options);
    this.muse = muse;
  }

  public override async request(...call: Parameters<HerdrDaemonClient["request"]>): ReturnType<HerdrDaemonClient["request"]> {
    return this.muse.answer(call[1], await super.request(...call));
  }
}
