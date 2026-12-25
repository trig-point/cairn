import { statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { geminiPresenceFolder, type HeldConversation } from "./gemini-lock.ts";

/** An agent the list shows as agy. */
export interface GeminiListedAgent {
  readonly paneId: string;
  readonly terminalId: string;
  readonly session: string | undefined;
}

export interface GeminiForeground {
  readonly terminalId: string;
  readonly workspaceId: string;
  readonly session: string | undefined;
  readonly pid: number;
  readonly startedAtMs: number;
  /** The `pane.process_info` reading, for the gateway lane's launch mark. */
  readonly info: unknown;
}

export interface GeminiSessionSyncOptions {
  /** The pane's foreground agy; undefined when the pane has none. Throws when it cannot be read. */
  readonly foreground: (paneId: string) => Promise<GeminiForeground | undefined>;
  readonly readHeld: (pids: readonly number[]) => Promise<ReadonlyMap<number, HeldConversation>>;
  readonly saved: (conversation: string) => boolean;
  /** Records the conversation on the lane's own route. False leaves the pane to the unrouted-agy check. */
  readonly record: (pane: GeminiForeground & { readonly paneId: string }, conversation: string) => boolean;
  readonly report: (paneId: string, conversation: string) => Promise<void>;
  readonly refresh: () => void;
  /** Changes whenever an agy may have taken another conversation. */
  readonly folderStamp?: () => string;
  /** Changes whenever agy writes its conversation database. */
  readonly summariesStamp?: () => string;
  readonly onDiagnostic: (message: string, error?: unknown) => void;
}

/** A starting agy can hold no lock for a moment. */
const EMPTY_READINGS = 5;

interface PaneState {
  readonly terminalId: string;
  readonly session: string | undefined;
  emptyLeft: number;
  again: boolean;
  /** A held conversation agy has not saved yet. */
  unsaved?: string;
}

/** A new conversation adds a lock file; `/resume` to an older one only rewrites agy's last-conversations file. */
export function geminiSummariesStamp(geminiHome: string): string {
  return ["conversation_summaries.db", "conversation_summaries.db-wal"]
    .map((name) => statSync(join(geminiHome, name), { throwIfNoEntry: false })?.mtimeMs ?? 0).join(":");
}

export function geminiFolderStamp(geminiHome: string): string {
  return [geminiPresenceFolder(geminiHome), join(geminiHome, "cache", "last_conversations.json")]
    .map((path) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0).join(":");
}

/** Keeps the session Herdr lists for an agy pane the one its agy holds the lock of. */
export class GeminiSessionSync {
  private readonly options: GeminiSessionSyncOptions;
  private readonly panes = new Map<string, PaneState>();
  private readonly changed = new Set<string>();
  private readonly held = new Map<string, string>();
  private folder: string | undefined;
  private summaries: string | undefined;
  private running: Promise<void> | undefined;

  public constructor(options: GeminiSessionSyncOptions) {
    this.options = options;
  }

  /** True once this terminal's agy was seen holding that conversation's lock. */
  public proven(terminalId: string, conversation: string): boolean {
    return this.held.get(terminalId) === conversation;
  }

  public statusChanged(paneId: string): void {
    this.changed.add(paneId);
  }

  /** One pass at a time; a list that arrives during one is covered by the next. */
  public observe(agents: readonly GeminiListedAgent[]): Promise<void> {
    this.running ??= this.pass(agents)
      .catch((error: unknown) => this.options.onDiagnostic("Gemini conversations were not checked.", error))
      .finally(() => { this.running = undefined; });
    return this.running;
  }

  private async pass(agents: readonly GeminiListedAgent[]): Promise<void> {
    const listed = new Set(agents.map((agent) => agent.paneId));
    for (const paneId of this.panes.keys()) if (!listed.has(paneId)) this.panes.delete(paneId);
    const terminals = new Set(agents.map((agent) => agent.terminalId));
    for (const terminalId of this.held.keys()) if (!terminals.has(terminalId)) this.held.delete(terminalId);
    if (agents.length === 0) return;
    const folder = this.options.folderStamp?.();
    const folderChanged = folder !== this.folder;
    this.folder = folder;
    const summaries = this.options.summariesStamp?.();
    const written = summaries !== this.summaries;
    this.summaries = summaries;
    const due = agents.filter((agent) => {
      const state = this.panes.get(agent.paneId);
      return folderChanged || this.changed.has(agent.paneId) || state === undefined || state.again
        || state.emptyLeft > 0 || state.terminalId !== agent.terminalId || state.session !== agent.session
        // agy can save the row after the pane's last status change.
        || (written && state.unsaved !== undefined && this.options.saved(state.unsaved));
    });
    const read: (GeminiForeground & { paneId: string })[] = [];
    for (const agent of due) {
      this.changed.delete(agent.paneId);
      const before = this.panes.get(agent.paneId);
      const same = before?.terminalId === agent.terminalId;
      const state: PaneState = { terminalId: agent.terminalId, session: agent.session,
        emptyLeft: same ? before.emptyLeft : EMPTY_READINGS, again: false };
      this.panes.set(agent.paneId, state);
      try {
        const pane = await this.options.foreground(agent.paneId);
        if (pane !== undefined) read.push({ ...pane, paneId: agent.paneId });
      } catch (error: unknown) {
        state.again = true;
        this.options.onDiagnostic(`Gemini pane ${agent.paneId}: processes not read.`, error);
      }
    }
    if (read.length === 0) return;
    let held: ReadonlyMap<number, HeldConversation>;
    try {
      held = await this.options.readHeld(read.map((pane) => pane.pid));
    } catch (error: unknown) {
      for (const pane of read) this.panes.get(pane.paneId)!.again = true;
      throw error;
    }
    let reported = false;
    for (const pane of read) {
      const state = this.panes.get(pane.paneId)!;
      const lock = held.get(pane.pid) ?? "unknown";
      if (lock === "unknown") {
        state.again = true;
      } else if (lock === "none") {
        this.held.delete(pane.terminalId);
        state.emptyLeft = Math.max(0, state.emptyLeft - 1);
      } else {
        state.emptyLeft = 0;
        this.held.set(pane.terminalId, lock.conversation);
        if (lock.conversation === pane.session) continue;
        try {
          reported = await this.move(pane, lock.conversation, state) || reported;
        } catch (error: unknown) {
          state.again = true;
          this.options.onDiagnostic(`Gemini pane ${pane.paneId}: conversation not reported.`, error);
        }
      }
    }
    if (reported) this.options.refresh();
  }

  /** The route is recorded before Herdr hears of the conversation, so no resume can find it unrouted. */
  private async move(pane: GeminiForeground & { paneId: string }, conversation: string, state: PaneState): Promise<boolean> {
    if (!this.options.saved(conversation)) {
      state.unsaved = conversation;
      return false;
    }
    if (!this.options.record(pane, conversation)) return false;
    const now = await this.options.foreground(pane.paneId);
    if (now?.terminalId !== pane.terminalId || now.pid !== pane.pid || now.startedAtMs !== pane.startedAtMs) {
      state.again = true;
      return false;
    }
    await this.options.report(pane.paneId, conversation);
    const listed = (await this.options.foreground(pane.paneId))?.session;
    if (listed !== conversation) {
      // Herdr answers ok to a report it ignored.
      state.again = true;
      return false;
    }
    return true;
  }
}

/**
 * Whether agy has saved a turn of the conversation. The database is agy's own, so anything but a
 * readable row with a step reads as not saved.
 */
export function savedGeminiConversations(geminiHome: string, onDiagnostic: (message: string, error?: unknown) => void): (conversation: string) => boolean {
  let reported = false;
  return (conversation) => {
    let database: DatabaseSync | undefined;
    try {
      database = new DatabaseSync(join(geminiHome, "conversation_summaries.db"), { readOnly: true });
      database.exec("PRAGMA busy_timeout = 200");
      const row = database.prepare("SELECT step_count FROM conversation_summaries WHERE conversation_id = ?").get(conversation);
      return Number(row?.step_count ?? 0) > 0;
    } catch (error: unknown) {
      if (!reported) onDiagnostic("Gemini conversation summaries could not be read.", error);
      reported = true;
      return false;
    } finally {
      database?.close();
    }
  };
}
