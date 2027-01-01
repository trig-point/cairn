import { statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isSetupCheckAgentName } from "@cairn/contract";
import type { RawAgentSnapshot } from "@cairn/contract/fleet";
import type { StartAttempts } from "./actions/start-attempts.ts";
import { geminiPresenceFolder, sameGeminiConversation, type HeldConversation, type WindowsMuseLock } from "./gemini-lock.ts";
import { harnessArgv } from "./launch-readback.ts";
import { argvDigest, markedProcess, type LaunchMarker } from "./managed-pane-launch.ts";
import { WINDOWS_MUSE_RECHECK_MS } from "./process-table-rows.ts";

/** An agent the list shows as agy. */
export interface GeminiListedAgent {
  readonly paneId: string;
  readonly terminalId: string;
  readonly session: string | undefined;
}

export function setupCheckNameForConversation(agents: readonly RawAgentSnapshot[], conversation: string,
  proven: (terminalId: string, conversation: string) => boolean): string | undefined {
  const matches = agents.filter(agent => agent.agent === "agy" && typeof agent.name === "string" && isSetupCheckAgentName(agent.name)
    && sameGeminiConversation(agent.agent_session?.value, conversation) && proven(agent.terminal_id, conversation));
  return matches.length === 1 ? matches[0]?.name ?? undefined : undefined;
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

type ForegroundReading = Omit<GeminiForeground, "startedAtMs"> & { readonly startedAtMs?: number };
export type GeminiRouteProcess = Pick<GeminiForeground, "terminalId" | "pid" | "startedAtMs" | "info">;
type WindowsRoute = "pending" | "other" | (() => boolean);
type StarterProof = (marker: LaunchMarker, pane: GeminiRouteProcess) => Promise<boolean | undefined>;

export interface GeminiSessionSyncOptions {
  /** The pane's foreground agy; undefined when the pane has none. Throws when it cannot be read. */
  readonly foreground: (paneId: string) => Promise<ForegroundReading | undefined>;
  readonly readHeld: (
    pids: readonly number[], onDiagnostic: (message: string, error: unknown) => void, signal?: AbortSignal,
  ) => Promise<ReadonlyMap<number, HeldConversation>>;
  /** Conversations with saved turns, keyed by lowercase UUID. Undefined when unread. */
  readonly saved: () => Pick<ReadonlySet<string>, "has"> | undefined;
  /** False when the conversation's route is not known, so Herdr is not told of it. */
  readonly record: (pane: GeminiForeground, conversation: string) => Promise<boolean>;
  readonly windowsRoute?: (pane: GeminiRouteProcess, conversation: string) => Promise<WindowsRoute>;
  readonly windowsMuse?: {
    read: (agents: readonly GeminiListedAgent[], signal: AbortSignal, onDiagnostic: (message: string, error: unknown) => void) =>
      Promise<readonly ({ pane: GeminiListedAgent; lock: Extract<WindowsMuseLock, { kind: "unreadable" | "skipped" }> }
        | { pane: GeminiForeground & { paneId: string }; lock: WindowsMuseLock })[]>;
    publish: (pane: GeminiForeground, lock: Extract<WindowsMuseLock, { kind: "bound" | "none" }>, observedAt: number) => boolean;
    matches: (pane: GeminiForeground, lock: Extract<WindowsMuseLock, { kind: "bound" | "none" }>) => boolean;
    withdraw: (terminalId: string) => void;
    clock?: () => number;
  };
  readonly report: (paneId: string, conversation: string, holderPids?: readonly number[]) => Promise<void>;
  /** The agent name Herdr lists for the pane; a report of another conversation drops it. */
  readonly listedName: (paneId: string, terminalId: string) => Promise<string | undefined>;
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
  recheckAt?: number;
  /** A held conversation agy has not saved yet. */
  unsaved?: string;
}

/** The Windows starter's record proves ownership after the terminal and arguments identify one start. */
export function windowsGeminiRoute(
  attempts: Pick<StartAttempts, "geminiTerminalLane" | "recordGeminiGatewayConversation"> | undefined,
  prove: StarterProof,
): NonNullable<GeminiSessionSyncOptions["windowsRoute"]> {
  const proven = new Map<string, Readonly<{ key: string; result: Promise<boolean | undefined> }>>();
  return async (pane, conversation) => {
    const argv = harnessArgv(pane.info);
    if (attempts === undefined || argv === undefined) return "other";
    const selector = { argvDigest: argvDigest(argv) };
    const lane = attempts.geminiTerminalLane(pane.terminalId, selector);
    if (lane === undefined || markedProcess(pane.info, lane.marker) !== pane.pid) return "other";
    if (!Number.isFinite(pane.startedAtMs)) return "pending";
    const key = JSON.stringify([lane.id, pane.pid, pane.startedAtMs]);
    let cached = proven.get(pane.terminalId);
    if (cached?.key !== key) {
      cached = { key, result: prove(lane.marker, pane) };
      proven.set(pane.terminalId, cached);
    }
    let matched: boolean | undefined;
    try { matched = await cached.result; }
    finally {
      if (matched !== true && cached === proven.get(pane.terminalId)) proven.delete(pane.terminalId);
    }
    if (matched !== true) return matched === false ? "other" : "pending";
    return () => attempts.geminiTerminalLane(pane.terminalId, selector)?.id === lane.id
      && attempts.recordGeminiGatewayConversation(lane.id, conversation);
  };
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

function fileStamp(path: string, onDiagnostic?: GeminiSessionSyncOptions["onDiagnostic"]): string {
  try { return String(statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0); }
  catch (error: unknown) { onDiagnostic?.("A Gemini change could not be read.", error); return "unread"; }
}

export function geminiSummariesStamp(geminiHome: string, onDiagnostic?: GeminiSessionSyncOptions["onDiagnostic"]): string {
  return ["conversation_summaries.db", "conversation_summaries.db-wal"]
    .map(name => fileStamp(join(geminiHome, name), onDiagnostic)).join(":");
}

/** A new conversation adds a lock file; `/resume` to an older one only rewrites agy's last-conversations file. */
export function geminiFolderStamp(geminiHome: string, onDiagnostic?: GeminiSessionSyncOptions["onDiagnostic"]): string {
  return [geminiPresenceFolder(geminiHome), join(geminiHome, "cache", "last_conversations.json")]
    .map(path => fileStamp(path, onDiagnostic)).join(":");
}

function notReported(label: string, pane: { readonly paneId: string }, conversation: string): string {
  return `${label} pane ${pane.paneId}: conversation ${conversation} not reported.`;
}

/** Keeps the session Herdr lists for an agy pane the one its agy holds the lock of. */
export class GeminiSessionSync {
  private readonly options: GeminiSessionSyncOptions;
  private readonly label: string;
  private readonly panes = new Map<string, PaneState>();
  private windowsMusePanes: ReadonlyMap<string, string> = new Map();
  private readonly windowsMuseEmpty = new Map<string, { terminalId: string; pid: number; startedAtMs: number; count: number }>();
  private readonly changed = new Set<string>();
  /** Null is an agy in front that holds no conversation; a terminal that is not known has no entry. */
  private readonly held = new Map<string, string | null>();
  /** By terminal: only its own end or change takes a start away. */
  private readonly started = new Map<string, Readonly<{ conversation: string; atMs: number; pid: number }>>();
  /** Terminals whose last read failed. Their proof stays, but a record is not marked from it. */
  private readonly unread = new Set<string>();
  /** Outlasts its agy, for a write that comes after the quit. */
  private readonly last = new Map<string, string | null>();
  private readonly lastWindows = new Map<string, Readonly<{ conversation: string; startedAtMs: number; pid: number }>>();
  private folder: string | undefined;
  private summaries: string | undefined;
  private running: Promise<void> | undefined;
  private missed = false;
  private readonly diagnosed = new Set<string>();
  private readonly remembered = new Set<string>();
  private readonly pendingNames = new Map<string, { key: string; name: string }>();
  private epoch = 0;
  private windowsRead = new AbortController();
  private savedNow: { readonly ids: Pick<ReadonlySet<string>, "has"> | undefined } | undefined;

  public constructor(options: GeminiSessionSyncOptions) {
    this.options = options;
    this.label = options.label ?? "Gemini";
  }

  /** When the agy last seen holding that conversation started. */
  public startedAt(conversation: string): number | undefined {
    const starts = [...this.started.values()].filter((start) => sameGeminiConversation(start.conversation, conversation)).map((start) => start.atMs);
    return starts.length === 0 ? undefined : Math.max(...starts);
  }

  /** True once this terminal's agy was seen holding that conversation's lock. */
  public proven(terminalId: string, conversation: string): boolean {
    return sameGeminiConversation(this.held.get(terminalId), conversation);
  }

  /** Windows keeps binding the listed session even while its lock is unread. */
  public allowsListedSession(terminalId: string, conversation: string): boolean {
    return this.options.windowsRoute !== undefined || this.proven(terminalId, conversation);
  }

  /** What each terminal's agy was last seen holding, excluding unread locks. */
  public heldNow(): ReadonlyMap<string, string | null> {
    return new Map([...this.held].filter(([terminalId]) => !this.unread.has(terminalId)));
  }

  /** What the terminal's agy was last seen holding, also after it ended. */
  public lastHeld(terminalId: string): string | null | undefined {
    return this.last.get(terminalId);
  }

  public readingFor(terminalId: string, pid: number): HeldConversation {
    const read = this.started.get(terminalId);
    return !this.unread.has(terminalId) && read?.pid === pid ? { conversation: read.conversation, startedAtMs: read.atMs } : "unknown";
  }

  /** A queued rotation can outlive the process whose conversation it records. */
  public holdForRotation(terminalId: string, launch: Pick<GeminiForeground, "pid" | "startedAtMs">, fromConversation: string): () => string | undefined {
    const epoch = this.epoch;
    const current = () => {
      const reading = this.lastWindows.get(terminalId);
      if (reading?.pid !== launch.pid || reading.startedAtMs !== launch.startedAtMs) return undefined;
      return sameGeminiConversation(reading.conversation, fromConversation) ? undefined : reading.conversation;
    };
    const confirmed = current();
    return () => epoch === this.epoch ? current() ?? confirmed : undefined;
  }

  public async windowsGatewayBack(pane: GeminiRouteProcess, conversation: string): Promise<boolean> {
    const epoch = this.epoch;
    const route = await this.options.windowsRoute?.(pane, conversation);
    return epoch === this.epoch && typeof route === "function";
  }

  private hold(terminalId: string, conversation: string | null): void {
    this.unread.delete(terminalId);
    if (!sameGeminiConversation(this.started.get(terminalId)?.conversation, conversation)) this.started.delete(terminalId);
    this.last.set(terminalId, conversation);
    if (sameGeminiConversation(this.held.get(terminalId), conversation)) return;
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
    this.windowsRead.abort();
    this.windowsRead = new AbortController();
    this.panes.clear();
    this.windowsMusePanes = new Map();
    this.windowsMuseEmpty.clear();
    this.changed.clear();
    this.held.clear();
    this.unread.clear();
    this.last.clear();
    this.lastWindows.clear();
    this.started.clear();
    this.diagnosed.clear();
    this.remembered.clear();
    this.pendingNames.clear();
    this.folder = undefined;
    this.missed = false;
    this.summaries = undefined;
  }

  public statusChanged(paneId: string): void {
    this.changed.add(paneId);
  }

  /** One pass at a time; a list that arrives during one is covered by the next. */
  public observe(agents: readonly GeminiListedAgent[]): Promise<void> {
    if (this.options.windowsMuse !== undefined) {
      this.windowsMusePanes = new Map(agents.map(agent => [agent.paneId, agent.terminalId]));
      for (const [paneId, empty] of this.windowsMuseEmpty) {
        if (this.windowsMusePanes.get(paneId) !== empty.terminalId) this.windowsMuseEmpty.delete(paneId);
      }
    }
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
    if (this.options.windowsRoute !== undefined || this.options.windowsMuse !== undefined) {
      return folderStamp?.() !== this.folder || this.options.summariesStamp?.() !== this.summaries
        || agents.length !== this.panes.size || agents.some(agent => this.changed.has(agent.paneId) || this.changedListing(agent));
    }
    return readAgain !== undefined && (agents.some(readAgain) || folderStamp?.() !== this.folder);
  }

  private async pass(agents: readonly GeminiListedAgent[]): Promise<void> {
    this.savedNow = undefined;
    if (this.windowsRead.signal.aborted) this.windowsRead = new AbortController();
    const epoch = this.epoch;
    this.forget(agents);
    if (agents.length === 0) return;
    if (this.options.windowsMuse !== undefined) {
      await this.readWindowsMuse(this.due(agents), epoch);
      return;
    }
    const read = await this.readForegrounds(this.due(agents), epoch);
    if (read.length === 0 || epoch !== this.epoch) return;
    const held = await this.readLocks(read, epoch);
    let reported = false;
    for (const pane of read) {
      if (epoch !== this.epoch) return;
      const lock = held.get(pane.pid) ?? "unknown";
      if (this.options.windowsRoute !== undefined) reported = await this.applyWindows(pane, lock, epoch) || reported;
      else if (pane.startedAtMs !== undefined) reported = await this.apply({ ...pane, startedAtMs: pane.startedAtMs }, lock) || reported;
    }
    if (reported) this.options.refresh();
  }

  private async readWindowsMuse(agents: readonly GeminiListedAgent[], epoch: number): Promise<void> {
    if (agents.length === 0 || this.options.windowsMuse === undefined) return;
    const { read, publish, matches, withdraw, clock } = this.options.windowsMuse;
    const stillListed = (pane: GeminiListedAgent) => this.windowsMusePanes.get(pane.paneId) === pane.terminalId;
    for (const agent of agents) {
      this.changed.delete(agent.paneId);
      this.panes.set(agent.paneId, { ...agent, again: false, emptyLeft: 0 });
    }
    const diagnose = (message: string, error: unknown) => {
      if (epoch === this.epoch) this.onDiagnosticOnce(message, error);
    };
    const results = await read(agents, this.windowsRead.signal, diagnose).catch((error: unknown) => {
      diagnose("Muse conversations were not checked.", error);
      return agents.map(pane => ({ pane, lock: { kind: "unreadable", reason: "other" } as const }));
    });
    if (epoch !== this.epoch) return;
    const observedAt = clock?.() ?? performance.now();
    const recheckAt = observedAt + WINDOWS_MUSE_RECHECK_MS;
    for (const agent of agents.filter(stillListed)) {
      this.panes.set(agent.paneId, { ...agent, again: false, emptyLeft: 0, recheckAt });
    }
    const proven = results.flatMap(({ pane, lock }) => {
      if (!stillListed(pane)) return [];
      switch (lock.kind) {
        case "skipped":
        case "unreadable":
          this.windowsMuseEmpty.delete(pane.paneId);
          withdraw(pane.terminalId);
          return [];
        case "bound":
        case "none": {
          if (!("pid" in pane) || lock.startedAtMs !== pane.startedAtMs) {
            this.windowsMuseEmpty.delete(pane.paneId);
            withdraw(pane.terminalId);
            return [];
          }
          const same = matches(pane, lock);
          if (!same) withdraw(pane.terminalId);
          if (lock.kind === "none" && !same && !this.enoughWindowsMuseEmpty(pane)) return [];
          this.windowsMuseEmpty.delete(pane.paneId);
          return [{ pane, lock, same }];
        }
        default:
          return lock satisfies never;
      }
    });
    let reported = false;
    for (const { pane, lock, same } of proven) {
      if (epoch !== this.epoch) return;
      if (!stillListed(pane)) continue;
      if (!same && !await this.confirmWindowsMuse(pane, epoch)) continue;
      if (epoch !== this.epoch) return;
      if (!stillListed(pane)) continue;
      reported = publish(pane, lock, observedAt) || reported;
      this.panes.set(pane.paneId, { terminalId: pane.terminalId, session: lock.kind === "bound" ? lock.conversation : undefined,
        again: false, emptyLeft: 0, recheckAt });
    }
    if (reported && epoch === this.epoch) this.options.refresh();
  }

  private enoughWindowsMuseEmpty({ paneId, terminalId, pid, startedAtMs }: GeminiForeground & { paneId: string }): boolean {
    const last = this.windowsMuseEmpty.get(paneId);
    const count = last?.terminalId === terminalId && last.pid === pid && last.startedAtMs === startedAtMs
      ? last.count + 1 : 1;
    this.windowsMuseEmpty.set(paneId, { terminalId, pid, startedAtMs, count });
    return count >= EMPTY_READINGS;
  }

  private async confirmWindowsMuse(pane: GeminiForeground & { paneId: string }, epoch: number): Promise<boolean> {
    try {
      const now = await this.options.foreground(pane.paneId);
      return epoch === this.epoch && now?.terminalId === pane.terminalId
        && now.pid === pane.pid && now.startedAtMs === pane.startedAtMs;
    } catch (error: unknown) {
      if (epoch === this.epoch) this.onDiagnosticOnce(`Muse pane ${pane.paneId}: processes not read.`, error);
      return false;
    }
  }

  private forget(agents: readonly GeminiListedAgent[]): void {
    const listed = new Set(agents.map((agent) => agent.paneId));
    for (const paneId of this.panes.keys()) if (!listed.has(paneId)) this.panes.delete(paneId);
    for (const paneId of this.changed) if (!listed.has(paneId)) this.changed.delete(paneId);
    const terminals = new Set(agents.map((agent) => agent.terminalId));
    for (const terminalId of this.held.keys()) if (!terminals.has(terminalId)) this.held.delete(terminalId);
    for (const terminalId of this.started.keys()) if (!terminals.has(terminalId)) this.started.delete(terminalId);
    for (const terminalId of this.pendingNames.keys()) if (!terminals.has(terminalId)) this.pendingNames.delete(terminalId);
  }

  /** The panes whose lock is read on this list. */
  private due(agents: readonly GeminiListedAgent[]): readonly GeminiListedAgent[] {
    const folder = this.options.folderStamp?.();
    const folderChanged = folder !== this.folder;
    this.folder = folder;
    const summaries = this.options.summariesStamp?.();
    const written = summaries !== this.summaries;
    this.summaries = summaries;
    if (this.options.windowsMuse !== undefined) {
      const now = this.options.windowsMuse.clock?.() ?? performance.now();
      return agents.filter(agent => this.changed.has(agent.paneId) || this.changedListing(agent)
        || now >= (this.panes.get(agent.paneId)?.recheckAt ?? 0));
    }
    if (this.options.windowsRoute !== undefined) return agents.filter(agent => {
      const state = this.panes.get(agent.paneId);
      if (state === undefined || this.changedListing(agent)) return true;
      if (this.changed.has(agent.paneId) || folderChanged || written) state.emptyLeft = EMPTY_READINGS;
      return state.emptyLeft > 0;
    });
    return agents.filter((agent) => folderChanged || this.options.readAgain?.(agent) === true || this.paneDue(agent, written));
  }

  private changedListing(agent: GeminiListedAgent): boolean {
    const state = this.panes.get(agent.paneId);
    return state?.terminalId !== agent.terminalId || !sameGeminiConversation(state.session, agent.session);
  }

  private paneDue(agent: GeminiListedAgent, written: boolean): boolean {
    const state = this.panes.get(agent.paneId);
    if (state === undefined || this.changed.has(agent.paneId) || state.again || state.emptyLeft > 0) return true;
    if (this.changedListing(agent)) return true;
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

  private async readForegrounds(agents: readonly GeminiListedAgent[], epoch: number): Promise<readonly (ForegroundReading & { paneId: string })[]> {
    const read: (ForegroundReading & { paneId: string })[] = [];
    for (const agent of agents) {
      if (epoch !== this.epoch) break;
      const pane = await this.readForeground(agent, epoch);
      if (pane !== undefined) read.push({ ...pane, paneId: agent.paneId });
    }
    return read;
  }

  private async readForeground({ paneId, terminalId, session }: GeminiListedAgent, epoch: number): Promise<ForegroundReading | undefined> {
    this.changed.delete(paneId);
    const before = this.panes.get(paneId);
    const windows = this.options.windowsRoute !== undefined;
    const same = before?.terminalId === terminalId && (!windows || sameGeminiConversation(before.session, session));
    const state: PaneState = { terminalId, session, emptyLeft: same ? before.emptyLeft : EMPTY_READINGS, again: false };
    this.panes.set(paneId, state);
    if (windows) {
      state.emptyLeft -= 1;
      if (!same) this.unread.add(terminalId);
    }
    try {
      const pane = await this.options.foreground(paneId);
      if (epoch !== this.epoch) return undefined;
      if (pane === undefined) {
        this.held.delete(terminalId);
        if (windows) this.started.delete(terminalId);
        else state.emptyLeft = Math.max(0, state.emptyLeft - 1);
      } else if (!windows || pane.terminalId === terminalId && sameGeminiConversation(pane.session, session)) return pane;
      else this.unread.add(terminalId);
    } catch (error: unknown) {
      if (epoch !== this.epoch) return undefined;
      state.again = true;
      this.unread.add(terminalId);
      this.onDiagnosticOnce(`${this.label} pane ${paneId}: processes not read.`, error);
    }
    return undefined;
  }

  private async readLocks(read: readonly (ForegroundReading & { paneId: string })[], epoch: number): Promise<ReadonlyMap<number, HeldConversation>> {
    const windowsSignal = this.options.windowsRoute === undefined ? undefined : this.windowsRead.signal;
    try {
      return await this.options.readHeld(read.map((pane) => pane.pid), (message, error) => {
        if (epoch === this.epoch) this.onDiagnosticOnce(message, error);
      }, windowsSignal);
    } catch (error: unknown) {
      if (epoch !== this.epoch) return new Map();
      for (const pane of read) {
        const state = this.panes.get(pane.paneId);
        if (state !== undefined) state.again = true;
        this.unread.add(pane.terminalId);
      }
      throw error;
    }
  }

  private async stillWindows(paneId: string, pane: GeminiForeground, conversation: string, epoch: number, session = pane.session): Promise<boolean> {
    if (epoch !== this.epoch) return false;
    const now = await this.options.foreground(paneId);
    if (epoch !== this.epoch || now?.terminalId !== pane.terminalId || now.pid !== pane.pid
      || !sameGeminiConversation(now.session, session)) return false;
    const lock = (await this.readLocks([{ ...now, paneId }], epoch)).get(now.pid);
    return epoch === this.epoch && typeof lock === "object" && lock.startedAtMs === pane.startedAtMs
      && sameGeminiConversation(lock.conversation, conversation);
  }

  private async applyWindows(read: ForegroundReading & { paneId: string }, lock: HeldConversation, epoch: number): Promise<boolean> {
    const { paneId, terminalId, pid } = read;
    const state = this.panes.get(paneId)!;
    if (lock === "skipped") { state.emptyLeft += 1; return false; }
    if (typeof lock !== "object" || lock.startedAtMs === undefined) {
      this.unread.add(terminalId);
      if (lock === "none" && state.emptyLeft === 0) this.hold(terminalId, null);
      return false;
    }
    const { conversation, startedAtMs } = lock;
    const pane = { ...read, startedAtMs };
    this.lastWindows.set(terminalId, { conversation, startedAtMs, pid });
    this.hold(terminalId, conversation);
    this.started.set(terminalId, { conversation, atMs: startedAtMs, pid });
    try { return await this.writeWindowsConversation(pane, conversation, state, epoch); }
    catch (error: unknown) { this.onDiagnosticOnce(notReported(this.label, pane, conversation), error); return false; }
  }

  private async writeWindowsConversation(pane: GeminiForeground & { paneId: string }, conversation: string, state: PaneState, epoch: number): Promise<boolean> {
    const { paneId, terminalId, pid, startedAtMs } = pane;
    const settle = () => { state.emptyLeft = 0; };
    const id = conversation.toLowerCase();
    const key = JSON.stringify([terminalId, pid, startedAtMs, id]);
    const pending = this.pendingName(terminalId, key);
    const listed = sameGeminiConversation(conversation, pane.session);
    if (listed && pending !== undefined) {
      if (await this.restoreWindowsName(pane, conversation, pending, epoch)) settle();
      return false;
    }
    const still = async () => {
      const same = await this.stillWindows(paneId, pane, conversation, epoch);
      if (!same && epoch === this.epoch) this.unread.add(terminalId);
      return same;
    };
    if (!listed) {
      const saved = this.saved();
      if (saved === undefined) return false;
      if (!saved.has(id)) { settle(); return false; }
    } else if (this.remembered.has(key)) { settle(); return false; }
    const route = await this.options.windowsRoute!(pane, conversation);
    if (route === "pending") return false;
    if (route === "other") { settle(); return false; }
    if (!await still()) return false;
    if (!route()) { settle(); return false; }
    if (listed) { this.remembered.add(key); settle(); return false; }
    const name = await this.options.listedName(paneId, terminalId) ?? pending;
    if (!await still()) return false;
    await this.reportWindows(pane, conversation, key, name, epoch);
    if (epoch !== this.epoch || !sameGeminiConversation((await this.options.foreground(paneId))?.session, conversation)) return false;
    this.remembered.add(key);
    if (!this.pendingNames.has(terminalId)) settle();
    return true;
  }

  private pendingName(terminalId: string, key: string): string | undefined {
    const pending = this.pendingNames.get(terminalId);
    if (pending?.key === key) return pending.name;
    this.pendingNames.delete(terminalId);
    return undefined;
  }

  private async reportWindows(pane: GeminiForeground & { paneId: string }, conversation: string, key: string,
    name: string | undefined, epoch: number): Promise<void> {
    const { paneId, terminalId } = pane;
    if (name !== undefined) this.pendingNames.set(terminalId, { key, name });
    try { await this.options.report(paneId, conversation); }
    finally {
      if (name !== undefined && epoch === this.epoch) await this.restoreWindowsName(pane, conversation, name, epoch);
    }
  }

  private async restoreWindowsName(pane: GeminiForeground & { paneId: string }, conversation: string, name: string, epoch: number): Promise<boolean> {
    if (!await this.keepName(pane, conversation, name, epoch) || epoch !== this.epoch) return false;
    this.pendingNames.delete(pane.terminalId);
    return true;
  }

  /** True when Herdr was told of another conversation. */
  private async apply(pane: GeminiForeground & { paneId: string }, lock: HeldConversation): Promise<boolean> {
    const state = this.panes.get(pane.paneId)!;
    if (lock === "skipped") return false;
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
    this.started.set(pane.terminalId, { conversation: lock.conversation, atMs: pane.startedAtMs, pid: pane.pid });
    try {
      if (sameGeminiConversation(lock.conversation, pane.session)) {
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
    const key = `${pane.terminalId} ${conversation.toLowerCase()}`;
    if (this.remembered.has(key)) return;
    if (await this.options.record(pane, conversation)) this.remembered.add(key);
    else this.onDiagnosticOnce(notReported(this.label, pane, conversation), new Error("Its route is not known."));
  }

  /** The route is recorded before Herdr hears of the conversation, so no resume can find it unrouted. */
  private async move(pane: GeminiForeground & { paneId: string }, lock: Exclude<HeldConversation, string>, state: PaneState): Promise<boolean> {
    const { conversation, holderPids } = lock;
    const id = conversation.toLowerCase();
    const epoch = this.epoch;
    const saved = this.saved();
    if (saved === undefined) {
      state.again = true;
      return false;
    }
    if (!saved.has(id)) {
      state.unsaved = id;
      return false;
    }
    const now = await this.options.foreground(pane.paneId);
    if (now?.terminalId !== pane.terminalId || now.pid !== pane.pid || now.startedAtMs !== pane.startedAtMs) {
      state.again = true;
      return false;
    }
    if (!await this.options.record({ ...now, startedAtMs: now.startedAtMs }, conversation)) {
      this.onDiagnosticOnce(notReported(this.label, pane, conversation), new Error("Its route is not known."));
      return false;
    }
    if (epoch !== this.epoch) return false;
    const name = await this.options.listedName(pane.paneId, pane.terminalId);
    await this.reportNamed(pane, conversation, name, holderPids);
    const listed = (await this.options.foreground(pane.paneId))?.session;
    if (!sameGeminiConversation(listed, conversation)) {
      // Herdr answers ok to a report it ignored.
      state.again = true;
      return false;
    }
    return true;
  }

  private async reportNamed(pane: GeminiForeground & { paneId: string }, conversation: string, name: string | undefined,
    holderPids?: readonly number[]): Promise<void> {
    try {
      if (holderPids === undefined) await this.options.report(pane.paneId, conversation);
      else await this.options.report(pane.paneId, conversation, holderPids);
    }
    finally {
      // A report can throw after Herdr applied it, and the name is gone then too.
      if (name !== undefined) await this.keepName(pane, conversation, name);
    }
  }

  /** Cairn finds an agent by this name. A failure is said once, and the report stands. */
  private async keepName(pane: GeminiForeground & { paneId: string }, conversation: string, name: string, epoch?: number): Promise<boolean> {
    const { paneId } = pane;
    const lost = `${this.label} pane ${paneId}: the agent may not be listed as ${name} any more.`;
    try {
      // Another agent can have taken the pane, and must not get this one's name.
      const done = await renameUnnamed({
        stillThat: async () => {
          if (epoch !== undefined) return await this.stillWindows(paneId, pane, conversation, epoch, conversation);
          const now = await this.options.foreground(paneId);
          return now?.terminalId === pane.terminalId && now.pid === pane.pid && now.startedAtMs === pane.startedAtMs
            && sameGeminiConversation(now.session, conversation);
        },
        listedName: async () => await this.options.listedName(paneId, pane.terminalId),
        rename: async () => {
          if (epoch === undefined || epoch === this.epoch) await this.options.rename(paneId, name);
        },
      });
      // Its own sentence, so that a later failed rename is still logged.
      if (done === "other") {
        this.onDiagnosticOnce(`${this.label} pane ${paneId}: not renamed to ${name}.`, new Error("The pane does not show the reported agent and conversation."));
        return false;
      }
      if (done === "renamed" && await this.options.listedName(paneId, pane.terminalId) !== name) {
        this.onDiagnosticOnce(lost, new Error("The listing did not follow the rename."));
        return false;
      }
      return true;
    } catch (error: unknown) {
      this.onDiagnosticOnce(lost, error);
      return false;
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
      return new Set(rows.map((row) => String(row.conversation_id).toLowerCase()));
    } catch (error: unknown) {
      if (!reported) onDiagnostic("Gemini conversation summaries could not be read.", error);
      reported = true;
      return undefined;
    } finally {
      database?.close();
    }
  };
}
