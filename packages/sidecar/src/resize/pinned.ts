import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { live } from "../terminal-operator.ts";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PINNED_PANE_SIZE, type PinnedSizeState } from "@cairn/contract";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import type { MachineAuthorityRegistry } from "../connector-uplink/machine-authority.ts";
import type { AgentFeedMessage as FeedEvent } from "../feed/types.ts";
import { occurrenceLeaseKey } from "../lease/index.ts";
import { checkNamedDirector, DIRECTOR_REFUSALS } from "../named-director.ts";
import type { RouterDispositionTable } from "../router/router.ts";
import { trackedResizeOutcome, type TrackedResizeOutcome } from "./reconciler.ts";

/** The waits after each try to set the size back. After the last one Cairn stops trying. */
export const PINNED_SIZE_RETRY_MS = [2_000, 10_000, 60_000] as const;
/** A setting whose agent was not listed for this long is deleted. */
export const PINNED_SIZE_KEEP_MS = 90 * 24 * 60 * 60_000;
const SEEN_LAG_MS = 60 * 60_000;

type Geometry = Readonly<{ width: number; height: number }>;
type PinnedSizeTimer = (callback: () => void, delayMs: number) => () => void;

/** How long a pane whose agent ended waits for a row to say who came. */
export const PINNED_SIZE_DEPARTED_MS = 60_000;

type Listed = Readonly<{
  nodeId: string; paneId: string; occurrenceId: string; agentId: string; sessionId: string | null;
  cairnAgentId: string; rows: number | undefined; columns: number | undefined;
  departed?: boolean;
}>;
type Keeping = { tries: number; cancel: (() => void) | undefined; heldSince?: number | undefined; gaveUp?: boolean };

export type PinnedSizesOptions = Readonly<{
  path: string;
  afterOpen?: (start: () => void) => void;
  authority: Pick<MachineAuthorityRegistry, "dispatch">;
  callDeadlineMs: number;
  onDiagnostic: (message: string) => void;
  /** Told of each resize sent, as a viewer's is: the applied columns are recorded from it. */
  onSent?: (nodeId: string, paneId: string, outcome: Promise<TrackedResizeOutcome>) => void;
  nowMs?: () => number;
  timer?: PinnedSizeTimer;
}>;

const defaultTimer: PinnedSizeTimer = (callback, delayMs) => {
  const handle = setTimeout(callback, delayMs);
  handle.unref();
  return () => { clearTimeout(handle); };
};

const agentKey = (nodeId: string, cairnAgentId: string): string => JSON.stringify([nodeId, cairnAgentId]);
const paneKey = (nodeId: string, paneId: string): string => JSON.stringify([nodeId, paneId]);
const matches = ({ rows, columns }: Listed): boolean => rows === PINNED_PANE_SIZE.rows && columns === PINNED_PANE_SIZE.columns;

/**
 * Which agents keep one terminal size, stored under the Cairn agent ID, which outlives restarts and resumes.
 * It decides the size every resize sends to such a pane, and sets the size back when it drifts.
 */
export class PinnedSizes {
  readonly #options: PinnedSizesOptions;
  /** Missing when the file could not be opened: the host runs, and every view sizes its pane. */
  readonly #database: DatabaseSync | undefined;
  readonly #announced = new Map<string, string>();
  /** Panes whose agent left, each with the timer that ends their setting. */
  readonly #awaiting = new Map<string, Readonly<{ cairnAgentId: string; cancel: () => void }>>();
  #released: ((nodeId: string, paneId: string) => void) | undefined;
  #changed: ((nodeId: string, cairnAgentId: string, paneId: string | undefined) => void) | undefined;
  /** The stored settings, with when each agent was last listed. */
  readonly #pinned = new Map<string, number>();
  readonly #listed = new Map<string, Listed>();
  readonly #keeping = new Map<string, Keeping>();
  #closed = false;

  public constructor(options: PinnedSizesOptions) {
    this.#options = options;
    this.#database = this.#open();
    (options.afterOpen ?? (start => start()))(() => {
      const cutoff = this.#now() - PINNED_SIZE_KEEP_MS;
      try {
        this.#database?.prepare("DELETE FROM pinned_sizes WHERE seen_ms < ?").run(cutoff);
        for (const [key, seen] of this.#pinned) if (seen < cutoff) this.#pinned.delete(key);
      } catch (error) { this.close(); this.#pinned.clear(); options.onDiagnostic(`pinned sizes are unavailable: ${String(error)}`); }
    });
  }

  public get available(): boolean {
    return !this.#closed && this.#database !== undefined;
  }

  #open(): DatabaseSync | undefined {
    let database: DatabaseSync | undefined;
    try {
      mkdirSync(dirname(this.#options.path), { recursive: true, mode: 0o700 });
      database = new DatabaseSync(this.#options.path);
      database.exec("CREATE TABLE IF NOT EXISTS pinned_sizes (node_id TEXT NOT NULL, cairn_agent_id TEXT NOT NULL, seen_ms INTEGER NOT NULL, PRIMARY KEY (node_id, cairn_agent_id)) STRICT");
      for (const row of database.prepare("SELECT node_id, cairn_agent_id, seen_ms FROM pinned_sizes WHERE seen_ms >= ?").all(this.#now() - PINNED_SIZE_KEEP_MS)) {
        this.#pinned.set(agentKey(String(row.node_id), String(row.cairn_agent_id)), Number(row.seen_ms));
      }
      return database;
    } catch (error: unknown) {
      this.#options.onDiagnostic(`pinned sizes are unavailable: ${String(error)}`);
      this.#pinned.clear();
      database?.close();
      return undefined;
    }
  }

  /** The one place that decides what size reaches a pane: a viewer's size never reaches a pinned one. */
  public sizeFor(nodeId: string, paneId: string, asked: Geometry): Geometry {
    const listed = this.#listed.get(paneKey(nodeId, paneId));
    return listed !== undefined && this.#pinned.has(agentKey(nodeId, listed.cairnAgentId))
      ? { width: PINNED_PANE_SIZE.columns, height: PINNED_PANE_SIZE.rows }
      : asked;
  }

  /** Hears of each pane that stops keeping a size because nobody came after its agent. */
  onPaneReleased(released: (nodeId: string, paneId: string) => void): void { this.#released = released; }

  /** Hears of each agent whose kept size stands differently than it did. */
  onStateChange(changed: (nodeId: string, cairnAgentId: string, paneId: string | undefined) => void): void { this.#changed = changed; }

  /** What a row says. While its ID cannot be read, the pane answers as it stood; undefined when nothing is known. */
  rowState(nodeId: string, row: Readonly<{ paneId: string; cairnAgentId?: string | null | undefined; cairnAgentIdStatus?: string | undefined }>): PinnedSizeState | "unavailable" | undefined {
    const cairnAgentId = row.cairnAgentId
      || (row.cairnAgentIdStatus === "none" ? undefined : this.#listed.get(paneKey(nodeId, row.paneId))?.cairnAgentId);
    if (!cairnAgentId) return undefined;
    return this.available ? this.state(nodeId, cairnAgentId) : "unavailable";
  }

  // Later, because a reading that changes the state arrives from inside the feed's own publishing.
  #announce(nodeId: string, cairnAgentId: string): void {
    queueMicrotask(() => {
      if (this.#closed) return;
      const key = agentKey(nodeId, cairnAgentId);
      const state = this.state(nodeId, cairnAgentId);
      if ((this.#announced.get(key) ?? "off") === state) return;
      this.#announced.set(key, state);
      const listed = [...this.#listed.values()].find((agent) => agentKey(agent.nodeId, agent.cairnAgentId) === key);
      this.#changed?.(nodeId, cairnAgentId, listed?.paneId);
    });
  }

  public state(nodeId: string, cairnAgentId: string): PinnedSizeState {
    const key = agentKey(nodeId, cairnAgentId);
    if (!this.#pinned.has(key)) return "off";
    const listed = [...this.#listed.values()].find((agent) => agentKey(agent.nodeId, agent.cairnAgentId) === key);
    if (listed !== undefined && matches(listed)) return "kept";
    return (this.#keeping.get(key)?.tries ?? 0) >= PINNED_SIZE_RETRY_MS.length ? "cannot-keep" : "setting";
  }

  public set(nodeId: string, cairnAgentId: string, on: boolean): void {
    const key = agentKey(nodeId, cairnAgentId);
    if (this.#database === undefined || this.#closed) throw new Error("pinned sizes are unavailable");
    if (!on) {
      this.#database.prepare("DELETE FROM pinned_sizes WHERE node_id = ? AND cairn_agent_id = ?").run(nodeId, cairnAgentId);
      this.#stop(key);
      this.#pinned.delete(key);
      this.#announce(nodeId, cairnAgentId);
      return;
    }
    this.#store(nodeId, cairnAgentId, this.#now());
    this.#stop(key);
    this.#announce(nodeId, cairnAgentId);
    for (const listed of this.#listed.values()) if (listed.departed !== true && agentKey(listed.nodeId, listed.cairnAgentId) === key) this.#keep(listed);
  }

  public observeFeed({ nodeId, message }: FeedEvent): void {
    // The feed can still deliver while the host shuts down.
    if (this.#closed) return;
    if (message.type === "agent.gone") {
      this.#depart(nodeId, message);
      return;
    }
    if (message.type !== "agent.state") return;
    const before = this.#listed.get(paneKey(nodeId, message.paneId));
    // An ID that cannot be read is not "no agent": the pane keeps its entry, whoever occupies it now.
    const cairnAgentId = message.cairnAgentIdStatus === "bound" ? message.cairnAgentId
      : message.cairnAgentIdStatus === "none" ? undefined : before?.cairnAgentId;
    if (before !== undefined && before.cairnAgentId !== cairnAgentId) this.#leave(before);
    if (!cairnAgentId) return;
    this.#settleAwaiting(nodeId, message);
    const listed: Listed = { nodeId, paneId: message.paneId, occurrenceId: message.occurrenceId, agentId: message.agentId,
      sessionId: message.sessionId ?? null, cairnAgentId, rows: message.nativeRows, columns: message.nativeColumns };
    // An agent that moved is only where it was listed last.
    for (const [pane, other] of this.#listed) if (other.nodeId === nodeId && other.cairnAgentId === cairnAgentId) this.#listed.delete(pane);
    this.#listed.set(paneKey(nodeId, message.paneId), listed);
    const key = agentKey(nodeId, listed.cairnAgentId);
    const seen = this.#pinned.get(key);
    if (seen === undefined) return;
    if (this.#now() - seen >= SEEN_LAG_MS) {
      try {
        this.#store(nodeId, listed.cairnAgentId, this.#now());
      } catch (error: unknown) {
        // A later reading writes it again.
        this.#options.onDiagnostic(`pinned size last-seen time not saved: ${String(error)}`);
      }
    }
    this.#keep(listed);
  }

  // Only the same agent's ID ends the wait; an unread store starts the minute again.
  #settleAwaiting(nodeId: string, row: Readonly<{ paneId: string; cairnAgentId?: string | null | undefined; cairnAgentIdStatus?: string | undefined }>): void {
    const pane = paneKey(nodeId, row.paneId);
    const waiting = this.#awaiting.get(pane);
    if (waiting === undefined) return;
    if (row.cairnAgentIdStatus === "bound" && row.cairnAgentId === waiting.cairnAgentId) {
      waiting.cancel();
      this.#awaiting.delete(pane);
    } else if (row.cairnAgentIdStatus === "store-unreadable") this.#await({ nodeId, paneId: row.paneId, cairnAgentId: waiting.cairnAgentId });
  }

  // A new conversation departs like any agent, so only a closed pane ends the setting at once.
  #depart(nodeId: string, gone: Readonly<{ paneId: string; occurrenceId: string; reason: string }>): void {
    const listed = this.#listed.get(paneKey(nodeId, gone.paneId));
    if (listed?.occurrenceId !== gone.occurrenceId) return;
    if (gone.reason === "pane-closed") {
      this.#leave(listed);
      return;
    }
    // The pane stays as it was until a row says who is in it.
    const key = agentKey(nodeId, listed.cairnAgentId);
    this.#stop(key);
    this.#announced.delete(key);
    this.#listed.set(paneKey(nodeId, gone.paneId), { ...listed, departed: true });
    this.#await(listed);
  }

  // The stored setting stays, so an ID that is named later brings the size back.
  #await({ nodeId, paneId, cairnAgentId }: Pick<Listed, "nodeId" | "paneId" | "cairnAgentId">): void {
    const pane = paneKey(nodeId, paneId);
    this.#awaiting.get(pane)?.cancel();
    const waiting = { cairnAgentId, cancel: (): void => undefined };
    this.#awaiting.set(pane, waiting);
    waiting.cancel = (this.#options.timer ?? defaultTimer)(() => {
      if (this.#closed || this.#awaiting.get(pane) !== waiting) return;
      this.#awaiting.delete(pane);
      const key = agentKey(nodeId, cairnAgentId);
      this.#listed.delete(pane);
      this.#stop(key);
      this.#announced.delete(key);
      if (!this.#pinned.has(key)) return;
      this.#changed?.(nodeId, cairnAgentId, paneId);
      this.#released?.(nodeId, paneId);
    }, PINNED_SIZE_DEPARTED_MS);
  }

  public close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const key of [...this.#keeping.keys()]) this.#stop(key);
    for (const waiting of this.#awaiting.values()) waiting.cancel();
    this.#database?.close();
  }

  #now(): number {
    return (this.#options.nowMs ?? Date.now)();
  }

  #store(nodeId: string, cairnAgentId: string, seenMs: number): void {
    this.#database?.prepare("INSERT OR REPLACE INTO pinned_sizes VALUES (?, ?, ?)").run(nodeId, cairnAgentId, seenMs);
    this.#pinned.set(agentKey(nodeId, cairnAgentId), seenMs);
  }

  #leave({ nodeId, paneId, cairnAgentId }: Listed): void {
    const key = agentKey(nodeId, cairnAgentId);
    this.#awaiting.get(paneKey(nodeId, paneId))?.cancel();
    this.#awaiting.delete(paneKey(nodeId, paneId));
    this.#listed.delete(paneKey(nodeId, paneId));
    this.#stop(key);
    this.#announced.delete(key);
  }

  #stop(key: string): void {
    this.#keeping.get(key)?.cancel?.();
    this.#keeping.delete(key);
  }

  /** A machine can take a resize again. */
  public retry(nodeId: string): void {
    if (this.#closed) return;
    for (const listed of this.#listed.values()) {
      if (listed.departed !== true && listed.nodeId === nodeId && this.#pinned.has(agentKey(nodeId, listed.cairnAgentId))) this.#keep(listed);
    }
  }

  // A drift counts against the same tries until the size has held for the longest pause, so a herdr client is not fought for ever.
  #keep(listed: Listed): void {
    this.#announce(listed.nodeId, listed.cairnAgentId);
    const key = agentKey(listed.nodeId, listed.cairnAgentId);
    let keeping = this.#keeping.get(key);
    if (matches(listed)) {
      if (keeping !== undefined) keeping.heldSince ??= this.#now();
      return;
    }
    if (keeping?.heldSince !== undefined && this.#now() - keeping.heldSince >= PINNED_SIZE_RETRY_MS.at(-1)!) {
      this.#stop(key);
      keeping = undefined;
    }
    if (keeping !== undefined) keeping.heldSince = undefined;
    if (keeping?.cancel !== undefined) return;
    if (keeping === undefined || keeping.tries < PINNED_SIZE_RETRY_MS.length) this.#try(key, listed, keeping ?? { tries: 0, cancel: undefined });
    else if (keeping.gaveUp !== true) {
      keeping.gaveUp = true;
      this.#options.onDiagnostic(`pinned size pane ${listed.paneId} on ${listed.nodeId} cannot be kept after ${keeping.tries} tries`);
    }
  }

  #try(key: string, listed: Listed, keeping: Keeping): void {
    const { nodeId, paneId, occurrenceId, agentId, sessionId } = listed;
    const outcome = this.#options.authority.dispatch(nodeId,
      { sessionKey: occurrenceLeaseKey(nodeId, occurrenceId), ownerId: "pinned-size", epoch: 1 },
      "pane.resize", { paneId, ...PINNED_PANE_SIZE, occupant: { terminalId: agentId, sessionId } },
      // Not a viewer's resize: it stands over whoever holds the input lease, for as long as the setting does.
      { deadline: Deadline.after(this.#options.callDeadlineMs, monotonicNowMs), mutation: true, operatorGrant: () => this.#pinned.has(key) });
    // A refused dispatch wrote nothing, so it is not a try; the next reading or admission asks again.
    if (outcome.kind === "refused") {
      this.#options.onDiagnostic(`pinned size pane ${paneId} on ${nodeId} not sent: ${outcome.reason}`);
      return;
    }
    this.#keeping.set(key, keeping);
    const delay = PINNED_SIZE_RETRY_MS[keeping.tries]!;
    keeping.tries += 1;
    keeping.cancel = (this.#options.timer ?? defaultTimer)(() => {
      keeping.cancel = undefined;
      const current = [...this.#listed.values()].find((agent) => agentKey(agent.nodeId, agent.cairnAgentId) === key);
      if (current !== undefined) this.#keep(current);
    }, delay);
    const settled = outcome.settled.then(({ settlement }) => {
      if (settlement.outcome === "refused" || settlement.outcome === "unsupported") {
        this.#options.onDiagnostic(`pinned size pane ${paneId} on ${nodeId} refused: ${JSON.stringify(settlement.reason)}`);
      }
      return trackedResizeOutcome(settlement);
    });
    this.#options.onSent?.(nodeId, paneId, settled);
    settled.catch((error: unknown) => {
      this.#options.onDiagnostic(`pinned size pane ${paneId} on ${nodeId} failed: ${String(error)}`);
    });
  }
}

type DirectorOptions = Parameters<typeof checkNamedDirector>[2] & Readonly<{
  pinned: PinnedSizes;
  /** Gives a released pane the size its viewer asked for. */
  sizeChanged: (nodeId: string, paneId: string) => void;
  onError: (error: Error) => void;
}>;

/** `agent.pane-size.set`: the operator turns an agent's kept size on or off from its page. */
export function operatorPaneSizeDisposition(options: Pick<DirectorOptions, "pinned" | "sizeChanged" | "onError">): RouterDispositionTable["agent.pane-size.set"] {
  return { kind: "handler", handle({ requestId, nodeId, paneId, cairnAgentId, keep }, context) {
    if (!live(context)) {
      context.send({ type: "error", requestId, code: "unauthorized", message: "Operator sign-in required" });
      return;
    }
    let outcome: "done" | "unavailable" = "done";
    try {
      options.pinned.set(nodeId, cairnAgentId, keep);
      if (!keep) options.sizeChanged(nodeId, paneId);
    } catch (error: unknown) {
      options.onError(new Error("pane size not saved", { cause: error }));
      outcome = "unavailable";
    }
    context.send({ type: "agent.pane-size.set.result", requestId, outcome });
  } };
}

/** `director.pane-size.request`: the named director reads or sets whether an agent keeps one terminal size. */
export function directorPaneSizeDisposition(options: DirectorOptions): RouterDispositionTable["director.pane-size.request"] {
  return { kind: "handler", handle({ requestId, paneId, operation }, context) {
    const refuse = (reason: string): void => { context.send({ type: "director.pane-size.result", requestId, outcome: "refused", reason }); };
    try {
      const director = checkNamedDirector(context, paneId, options);
      if ("refused" in director) return refuse(DIRECTOR_REFUSALS[director.refused]);
      // "off" would be a guess about a file nobody could read.
      if (!options.pinned.available) return refuse("this setting is unavailable on the host");
      const { nodeId, occurrenceId, action } = operation;
      const target = options.feed.getRoster({ completedOnly: true })
        .find((entry) => entry.nodeId === nodeId && entry.message.occurrenceId === occurrenceId)?.message;
      if (target === undefined) return refuse("no such agent");
      // The setting is kept under this ID, so without it another agent could be given the setting later.
      const { cairnAgentId } = target;
      if (target.cairnAgentIdStatus !== "bound" || !cairnAgentId) return refuse(`the agent has no confirmed ${PRODUCT_NAME} ID`);
      if (action !== "read") {
        options.pinned.set(nodeId, cairnAgentId, action === "keep");
        if (action === "release") options.sizeChanged(nodeId, target.paneId);
      }
      context.send({ type: "director.pane-size.result", requestId, outcome: "done", state: options.pinned.state(nodeId, cairnAgentId) });
    } catch (error: unknown) {
      options.onError(new Error("A pane size setting request failed", { cause: error }));
      refuse("the setting could not be saved");
    }
  } };
}
