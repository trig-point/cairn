import { statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StartAttempts } from "./actions/start-attempts.ts";
import { geminiPresenceFolder, type HeldConversation } from "./gemini-lock.ts";
import { markedProcess } from "./managed-pane-launch.ts";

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
  readonly readHeld: (
    pids: readonly number[], onDiagnostic: (message: string, error: unknown) => void,
  ) => Promise<ReadonlyMap<number, HeldConversation>>;
  /** The conversations agy has saved a turn of; undefined when that cannot be read just now. */
  readonly saved: () => Pick<ReadonlySet<string>, "has"> | undefined;
  /** False when the conversation's route is not known, so Herdr is not told of it. */
  readonly record: (pane: GeminiForeground, conversation: string) => Promise<boolean>;
  readonly report: (paneId: string, conversation: string, holderPids?: readonly number[]) => Promise<void>;
  /** The agent name Herdr lists for the pane; a report of another conversation drops it. */
  readonly listedName: (paneId: string) => Promise<string | undefined>;
  readonly rename: (paneId: string, name: string) => Promise<void>;
  readonly refresh: () => void;
  /** Changes whenever an agy may have taken another conversation. */
  readonly folderStamp?: () => string;
  /** A listed agent that is read at every list; one that arrives during a pass asks for another list. */
  readonly readAgain?: (agent: GeminiListedAgent) => boolean;
  /** Changes whenever agy writes its conversation database. */
  readonly summariesStamp?: () => string;
  readonly onDiagnostic: (message: string, error?: unknown) => void;
  /** The agent's name in diagnostics. */
  readonly label?: string;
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

/**
 * Records the conversation on the route of the lane this agy was started by. True only when the route
 * is known: recorded there, or an agy shown not to be a gateway one. Throws where it cannot be told yet.
 */
export async function recordGeminiRoute(
  attempts: Pick<StartAttempts, "geminiTerminalLane" | "recordGeminiGatewayConversation" | "rememberOwnGeminiConversation"> | undefined,
  identity: string | undefined, pane: GeminiForeground, conversation: string,
  gatewayMark: (pid: number) => Promise<boolean | undefined>,
): Promise<boolean> {
  if (attempts !== undefined && identity === undefined) throw new Error("The daemon's socket identity could not be read.");
  const lane = attempts?.geminiTerminalLane(pane.terminalId, identity!);
  if (lane !== undefined && markedProcess(pane.info, lane.marker) === pane.pid) {
    // False for a conversation begun on the own sign-in, which never becomes a gateway one.
    return attempts!.recordGeminiGatewayConversation(lane.id, conversation);
  }
  const gateway = await gatewayMark(pane.pid);
  if (gateway === undefined) throw new Error("The agy process environment could not be read.");
  // A gateway agy with no lane of its own has no route to remember.
  return !gateway && (attempts?.rememberOwnGeminiConversation(conversation) ?? true);
}

export function geminiSummariesStamp(geminiHome: string): string {
  return ["conversation_summaries.db", "conversation_summaries.db-wal"]
    .map((name) => statSync(join(geminiHome, name), { throwIfNoEntry: false })?.mtimeMs ?? 0).join(":");
}

/** A new conversation adds a lock file; `/resume` to an older one only rewrites agy's last-conversations file. */
export function geminiFolderStamp(geminiHome: string): string {
  return [geminiPresenceFolder(geminiHome), join(geminiHome, "cache", "last_conversations.json")]
    .map((path) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0).join(":");
}

function notReported(label: string, pane: { readonly paneId: string }, conversation: string): string {
  return `${label} pane ${pane.paneId}: conversation ${conversation} not reported.`;
}

/** Keeps the session Herdr lists for an agy pane the one its agy holds the lock of. */
export class GeminiSessionSync {
  private readonly options: GeminiSessionSyncOptions;
  private readonly label: string;
  private readonly panes = new Map<string, PaneState>();
  private readonly changed = new Set<string>();
  /** Null is an agy in front that holds no conversation; a terminal that is not known has no entry. */
  private readonly held = new Map<string, string | null>();
  /** By terminal: only its own end or change takes a start away. */
  private readonly started = new Map<string, Readonly<{ conversation: string; atMs: number }>>();
  /** Terminals whose last read failed. Their proof stays, but a record is not marked from it. */
  private readonly unread = new Set<string>();
  /** Outlasts its agy, for a write that comes after the quit. */
  private readonly last = new Map<string, string | null>();
  private folder: string | undefined;
  private summaries: string | undefined;
  private running: Promise<void> | undefined;
  private missed = false;
  private readonly diagnosed = new Set<string>();
  private readonly remembered = new Set<string>();
  private epoch = 0;
  private savedNow: { readonly ids: Pick<ReadonlySet<string>, "has"> | undefined } | undefined;

  public constructor(options: GeminiSessionSyncOptions) {
    this.options = options;
    this.label = options.label ?? "Gemini";
  }

  /** When the agy last seen holding that conversation started. */
  public startedAt(conversation: string): number | undefined {
    const starts = [...this.started.values()].filter((start) => start.conversation === conversation).map((start) => start.atMs);
    return starts.length === 0 ? undefined : Math.max(...starts);
  }

  /** True once this terminal's agy was seen holding that conversation's lock. */
  public proven(terminalId: string, conversation: string): boolean {
    return this.held.get(terminalId) === conversation;
  }

  /** What each terminal's agy holds now, for the list that is being judged. */
  public heldNow(): ReadonlyMap<string, string | null> {
    return new Map([...this.held].filter(([terminalId]) => !this.unread.has(terminalId)));
  }

  /** What the terminal's agy was last seen holding, also after it ended. */
  public lastHeld(terminalId: string): string | null | undefined {
    return this.last.get(terminalId);
  }

  private hold(terminalId: string, conversation: string | null): void {
    this.unread.delete(terminalId);
    if (this.started.get(terminalId)?.conversation !== conversation) this.started.delete(terminalId);
    this.last.set(terminalId, conversation);
    if (this.held.get(terminalId) === conversation) return;
    this.held.set(terminalId, conversation);
    // The record's mark follows this, and a quit can come before the next list.
    this.options.refresh();
  }

  private holdNothing(terminalId: string, state: PaneState): void {
    // After a conversation was read it counts at once, and the pane is read on: agy can be about to take its lock.
    if (state.emptyLeft === 0 && this.held.get(terminalId) !== null) {
      state.emptyLeft = EMPTY_READINGS;
      this.hold(terminalId, null);
      return;
    }
    state.emptyLeft = Math.max(0, state.emptyLeft - 1);
    if (state.emptyLeft === 0) this.hold(terminalId, null);
    else if (this.held.get(terminalId) !== null) this.held.delete(terminalId);
  }

  /** A new daemon numbers its panes and terminals afresh. */
  public reset(): void {
    this.epoch += 1;
    this.panes.clear();
    this.changed.clear();
    this.held.clear();
    this.unread.clear();
    this.last.clear();
    this.started.clear();
    this.diagnosed.clear();
    this.remembered.clear();
    this.folder = undefined;
    this.missed = false;
    this.summaries = undefined;
  }

  public statusChanged(paneId: string): void {
    this.changed.add(paneId);
  }

  /** One pass at a time; a list that arrives during one is covered by the next. */
  public observe(agents: readonly GeminiListedAgent[]): Promise<void> {
    if (this.running !== undefined) this.missed ||= this.wantsAnotherList(agents);
    this.running ??= this.pass(agents)
      .catch((error: unknown) => this.onDiagnosticOnce(`${this.label} conversations were not checked.`, error))
      .finally(() => {
        this.running = undefined;
        if (!this.missed) return;
        this.missed = false;
        this.options.refresh();
      });
    return this.running;
  }

  private wantsAnotherList(agents: readonly GeminiListedAgent[]): boolean {
    const { readAgain, folderStamp } = this.options;
    return readAgain !== undefined && (agents.some(readAgain) || folderStamp?.() !== this.folder);
  }

  private async pass(agents: readonly GeminiListedAgent[]): Promise<void> {
    this.savedNow = undefined;
    const epoch = this.epoch;
    this.forget(agents);
    if (agents.length === 0) return;
    const read = await this.readForegrounds(this.due(agents));
    if (read.length === 0) return;
    const held = await this.readLocks(read);
    let reported = false;
    for (const pane of read) {
      if (epoch !== this.epoch) return;
      reported = await this.apply(pane, held.get(pane.pid) ?? "unknown") || reported;
    }
    if (reported) this.options.refresh();
  }

  private forget(agents: readonly GeminiListedAgent[]): void {
    const listed = new Set(agents.map((agent) => agent.paneId));
    for (const paneId of this.panes.keys()) if (!listed.has(paneId)) this.panes.delete(paneId);
    const terminals = new Set(agents.map((agent) => agent.terminalId));
    for (const terminalId of this.held.keys()) if (!terminals.has(terminalId)) this.held.delete(terminalId);
    for (const terminalId of this.started.keys()) if (!terminals.has(terminalId)) this.started.delete(terminalId);
  }

  /** The panes whose lock is read on this list. */
  private due(agents: readonly GeminiListedAgent[]): readonly GeminiListedAgent[] {
    const folder = this.options.folderStamp?.();
    const folderChanged = folder !== this.folder;
    this.folder = folder;
    const summaries = this.options.summariesStamp?.();
    const written = summaries !== this.summaries;
    this.summaries = summaries;
    return agents.filter((agent) => folderChanged || this.options.readAgain?.(agent) === true || this.paneDue(agent, written));
  }

  private paneDue(agent: GeminiListedAgent, written: boolean): boolean {
    const state = this.panes.get(agent.paneId);
    if (state === undefined || this.changed.has(agent.paneId) || state.again || state.emptyLeft > 0) return true;
    if (state.terminalId !== agent.terminalId || state.session !== agent.session) return true;
    // agy can save the row after the pane's last status change.
    if (!written || state.unsaved === undefined) return false;
    const saved = this.saved();
    return saved === undefined || saved.has(state.unsaved);
  }

  /** Asked once per pass, however many panes wait. */
  private saved(): Pick<ReadonlySet<string>, "has"> | undefined {
    this.savedNow ??= { ids: this.options.saved() };
    return this.savedNow.ids;
  }

  private async readForegrounds(agents: readonly GeminiListedAgent[]): Promise<readonly (GeminiForeground & { paneId: string })[]> {
    const read: (GeminiForeground & { paneId: string })[] = [];
    for (const agent of agents) {
      this.changed.delete(agent.paneId);
      const before = this.panes.get(agent.paneId);
      const same = before?.terminalId === agent.terminalId;
      const state: PaneState = { terminalId: agent.terminalId, session: agent.session,
        emptyLeft: same ? before.emptyLeft : EMPTY_READINGS, again: false };
      this.panes.set(agent.paneId, state);
      try {
        const pane = await this.options.foreground(agent.paneId);
        if (pane !== undefined) read.push({ ...pane, paneId: agent.paneId });
        else {
          // The proof was an agy's, and there is none in front now.
          this.held.delete(agent.terminalId);
          state.emptyLeft = Math.max(0, state.emptyLeft - 1);
        }
      } catch (error: unknown) {
        state.again = true;
        this.unread.add(agent.terminalId);
        this.onDiagnosticOnce(`${this.label} pane ${agent.paneId}: processes not read.`, error);
      }
    }
    return read;
  }

  private async readLocks(read: readonly (GeminiForeground & { paneId: string })[]): Promise<ReadonlyMap<number, HeldConversation>> {
    try {
      return await this.options.readHeld(read.map((pane) => pane.pid), (message, error) => this.onDiagnosticOnce(message, error));
    } catch (error: unknown) {
      for (const pane of read) {
        const state = this.panes.get(pane.paneId);
        if (state !== undefined) state.again = true;
        this.unread.add(pane.terminalId);
      }
      throw error;
    }
  }

  /** True when Herdr was told of another conversation. */
  private async apply(pane: GeminiForeground & { paneId: string }, lock: HeldConversation): Promise<boolean> {
    const state = this.panes.get(pane.paneId)!;
    if (lock === "unknown") {
      state.again = true;
      this.unread.add(pane.terminalId);
      return false;
    }
    if (lock === "none") {
      this.holdNothing(pane.terminalId, state);
      return false;
    }
    state.emptyLeft = 0;
    this.hold(pane.terminalId, lock.conversation);
    this.started.set(pane.terminalId, { conversation: lock.conversation, atMs: pane.startedAtMs });
    try {
      if (lock.conversation === pane.session) {
        if (lock.holderPids !== undefined) await this.options.report(pane.paneId, lock.conversation, lock.holderPids);
        await this.remember(pane, lock.conversation);
        return false;
      }
      return await this.move(pane, lock, state);
    } catch (error: unknown) {
      state.again = true;
      this.onDiagnosticOnce(notReported(this.label, pane, lock.conversation), error);
      return false;
    }
  }

  private onDiagnosticOnce(message: string, error: unknown): void {
    if (this.diagnosed.has(message)) return;
    this.diagnosed.add(message);
    this.options.onDiagnostic(message, error);
  }

  /** A conversation Herdr lists already, from its own hook or a start, has its route remembered too. */
  private async remember(pane: GeminiForeground & { paneId: string }, conversation: string): Promise<void> {
    const key = `${pane.terminalId} ${conversation}`;
    if (this.remembered.has(key)) return;
    if (await this.options.record(pane, conversation)) this.remembered.add(key);
    else this.onDiagnosticOnce(notReported(this.label, pane, conversation), new Error("Its route is not known."));
  }

  /** The route is recorded before Herdr hears of the conversation, so no resume can find it unrouted. */
  private async move(pane: GeminiForeground & { paneId: string }, lock: Exclude<HeldConversation, string>, state: PaneState): Promise<boolean> {
    const { conversation, holderPids } = lock;
    const epoch = this.epoch;
    const saved = this.saved();
    if (saved === undefined) {
      state.again = true;
      return false;
    }
    if (!saved.has(conversation)) {
      state.unsaved = conversation;
      return false;
    }
    const now = await this.options.foreground(pane.paneId);
    if (now?.terminalId !== pane.terminalId || now.pid !== pane.pid || now.startedAtMs !== pane.startedAtMs) {
      state.again = true;
      return false;
    }
    if (!await this.options.record(now, conversation)) {
      this.onDiagnosticOnce(notReported(this.label, pane, conversation), new Error("Its route is not known."));
      return false;
    }
    if (epoch !== this.epoch) return false;
    const name = await this.options.listedName(pane.paneId);
    try {
      if (holderPids === undefined) await this.options.report(pane.paneId, conversation);
      else await this.options.report(pane.paneId, conversation, holderPids);
    } finally {
      // A report can throw after Herdr applied it, and the name is gone then too.
      if (name !== undefined) await this.keepName(pane, conversation, name);
    }
    const listed = (await this.options.foreground(pane.paneId))?.session;
    if (listed !== conversation) {
      // Herdr answers ok to a report it ignored.
      state.again = true;
      return false;
    }
    return true;
  }

  /** Cairn finds an agent by this name. A failure is said once, and the report stands. */
  private async keepName(pane: GeminiForeground & { paneId: string }, conversation: string, name: string): Promise<void> {
    const { paneId } = pane;
    const lost = `${this.label} pane ${paneId}: the agent may not be listed as ${name} any more.`;
    try {
      // Another agent can have taken the pane, and must not get this one's name.
      const done = await renameUnnamed({
        stillThat: async () => {
          const now = await this.options.foreground(paneId);
          return now?.terminalId === pane.terminalId && now.pid === pane.pid && now.startedAtMs === pane.startedAtMs && now.session === conversation;
        },
        listedName: async () => await this.options.listedName(paneId),
        rename: async () => await this.options.rename(paneId, name),
      });
      // Its own sentence, so that a later failed rename is still logged.
      if (done === "other") this.onDiagnosticOnce(`${this.label} pane ${paneId}: not renamed to ${name}.`, new Error("The pane does not show the reported agent and conversation."));
      if (done === "renamed" && await this.options.listedName(paneId) !== name) this.onDiagnosticOnce(lost, new Error("The listing did not follow the rename."));
    } catch (error: unknown) {
      this.onDiagnosticOnce(lost, error);
    }
  }
}

/** Names a pane only while it still shows that agent; a name set meanwhile is left. */
export async function renameUnnamed(pane: Readonly<{
  stillThat(): Promise<boolean>; listedName(): Promise<string | undefined>; rename(): Promise<void>;
}>): Promise<"other" | "named" | "renamed"> {
  if (!await pane.stillThat()) return "other";
  if (await pane.listedName() !== undefined) return "named";
  await pane.rename();
  return "renamed";
}

/**
 * The conversations agy has saved a turn of. The database is agy's own, so any failed read is no
 * answer and is asked again. It never waits, because the feed's callback asks.
 */
export function savedGeminiConversations(
  geminiHome: string, onDiagnostic: (message: string, error?: unknown) => void,
): () => ReadonlySet<string> | undefined {
  let reported = false;
  return () => {
    let database: DatabaseSync | undefined;
    try {
      database = new DatabaseSync(join(geminiHome, "conversation_summaries.db"), { readOnly: true });
      database.exec("PRAGMA busy_timeout = 0");
      const rows = database.prepare("SELECT conversation_id FROM conversation_summaries WHERE step_count > 0").all();
      return new Set(rows.map((row) => String(row.conversation_id)));
    } catch (error: unknown) {
      if (!reported) onDiagnostic("Gemini conversation summaries could not be read.", error);
      reported = true;
      return undefined;
    } finally {
      database?.close();
    }
  };
}
