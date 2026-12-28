import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { DaemonFeedSource } from "@cairn/contract/fleet";
import { HerdrDaemonClient } from "@cairn/herdr-client";

import { isProcessAlive } from "./claude-session-status.ts";
import { readHeldConversations, type GeminiLockOptions } from "./gemini-lock.ts";
import { GeminiSessionSync } from "./gemini-session-sync.ts";
import { withMuseSession } from "./muse-session-stamp.ts";

/** Where Muse keeps one registry file per conversation, held open by the muse-bin that is in it. */
export function museConversations(dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")):
  NonNullable<GeminiLockOptions["conversations"]> {
  return { folder: join(dataHome, "muse", "runtime", "muse", "sessions"), ending: ".json", program: /^muse-bin-/u };
}

/**
 * Which conversation each terminal's Muse holds. Herdr ignores a Muse report, so the connector keeps
 * it and adds it to Herdr's answers. Herdr never clears what it never took, so an entry ends with its
 * process.
 */
export class MuseSessions {
  private readonly entries = new Map<string, Readonly<{ conversation: string; pid: number; startedAtMs: number }>>();
  private socket: string | undefined;
  private readonly isAlive: (pid: number) => boolean;
  /** What the terminal's Muse was last read holding; null is a reading of none. */
  public lastHeld: (terminalId: string) => string | null | undefined = () => undefined;

  public constructor(isAlive: (pid: number) => boolean = isProcessAlive) {
    this.isAlive = isAlive;
  }

  public report(terminalId: string, conversation: string, pid: number, startedAtMs: number): void {
    this.entries.set(terminalId, { conversation, pid, startedAtMs });
  }

  /** The process the terminal's conversation belongs to. */
  public owner(terminalId: string): Readonly<{ pid: number; startedAtMs: number }> | undefined {
    return this.entries.get(terminalId);
  }

  public forget(terminalId: string): void {
    this.entries.delete(terminalId);
  }

  /** A suspended Muse is not read, and keeps its entry as Herdr keeps a reported session. */
  public conversation(terminalId: string): string | undefined {
    const entry = this.entries.get(terminalId);
    if (entry === undefined) return undefined;
    if (this.isAlive(entry.pid) && this.lastHeld(terminalId) !== null) return entry.conversation;
    this.entries.delete(terminalId);
    return undefined;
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
    if (method === "agent.list" && Array.isArray(body.agents)) return { ...body, agents: body.agents.map((row) => this.stamp(row)) } as Result;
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
  const panes = new Map<string, Readonly<{ terminalId: string; pid: number; startedAtMs: number }>>();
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
      const terminalId = pane.terminal_id;
      const owner = muse.owner(terminalId);
      // A suspended Muse is not in front, so only another start time under its number ends its pair there.
      const asked = pid ?? owner?.pid;
      if (asked === undefined) return undefined;
      const startedAtMs = await options.startedAt(asked);
      if (owner !== undefined && startedAtMs !== undefined && (owner.pid !== asked || owner.startedAtMs !== startedAtMs)) {
        muse.forget(terminalId);
        options.refresh();
      }
      if (pid === undefined) return undefined;
      if (startedAtMs === undefined) throw new Error("Unreadable Muse process start");
      panes.set(paneId, { terminalId, pid, startedAtMs });
      return { terminalId, workspaceId: pane.workspace_id, session: muse.conversation(terminalId), pid, startedAtMs, info };
    },
    readHeld: async (pids, onDiagnostic) => await readHeldConversations(pids, { conversations, onDiagnostic,
      ...(options.lsofPath === undefined ? {} : { lsofPath: options.lsofPath }) }),
    // Muse has no list of saved conversations, no route to record and no name that a report drops.
    saved: () => ({ has: () => true }),
    record: () => Promise.resolve(true),
    report: (paneId, conversation) => {
      const at = panes.get(paneId);
      if (at !== undefined) muse.report(at.terminalId, conversation, at.pid, at.startedAtMs);
      return Promise.resolve();
    },
    listedName: () => Promise.resolve(undefined),
    rename: () => Promise.resolve(),
    refresh: options.refresh,
    folderStamp: () => String(statSync(conversations.folder, { throwIfNoEntry: false })?.mtimeMs ?? 0),
    onDiagnostic: options.onDiagnostic,
  });
  muse.lastHeld = (terminalId) => sync.lastHeld(terminalId);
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
