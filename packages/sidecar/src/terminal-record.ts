import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import type { AgentStateMessage, ClientMessage, ServerMessage } from "@cairn/contract";
import type { TerminalListActionResult, TerminalOpenActionResult, TerminalPaneRef } from "@cairn/contract/fleet";
import { isLiveOperator } from "./access/index.ts";
import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import type { FeedConsumer } from "./feed/consumer.ts";
import type { AgentFeedMessage } from "./feed/types.ts";
import type { RouterHandlerContext } from "./router/router.ts";
import { OCCURRENCE_LEASE_KEY_PREFIX, occurrenceIdFromLeaseKey, type LeaseKey } from "./lease/index.ts";
import { namesAgent } from "./operator-ask-delivery.ts";
import { resolveSenderOnNode } from "./sender-identity.ts";

export type TerminalRow = Readonly<{
  id: string; nodeId: string; folder: string; label: string; openedAt: number; openDeadline: number;
}> & Readonly<
  | { state: "pending"; workspaceId: null; paneId: null; terminalId: null }
  | ({ state: "open" } & TerminalOpenActionResult)
>;

export type TerminalRecordOptions = Readonly<{
  path: string; diagnostics: (message: string) => void; nowMs?: (() => number) | undefined;
}>;

const causeOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/**
 * Open plain terminals, held in memory and written through to SQLite; the rows protect their panes.
 * Only a list that proves a pane gone removes a row, whatever happened to its machine.
 */
export class TerminalRecord {
  readonly #options: TerminalRecordOptions;
  #db: DatabaseSync | undefined;
  #rows = new Map<string, TerminalRow>();
  #loadFailureLogged = false;
  #closed = false;
  readonly #listeners = new Set<() => void>();

  public constructor(options: TerminalRecordOptions) {
    this.#options = options;
    this.#load();
  }

  /** Retried on every use until it succeeds, so a repaired file needs no restart. */
  #load(): DatabaseSync | undefined {
    if (this.#db !== undefined || this.#closed) return this.#db;
    const { path, diagnostics } = this.#options;
    let db: DatabaseSync | undefined;
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, "a", 0o600));
      db = new DatabaseSync(path);
      db.exec("PRAGMA journal_mode = WAL;"
        + "CREATE TABLE IF NOT EXISTS terminals (id TEXT PRIMARY KEY, node_id TEXT NOT NULL, workspace_id TEXT, pane_id TEXT,"
        + " terminal_id TEXT, folder TEXT NOT NULL, label TEXT NOT NULL, opened_at INTEGER NOT NULL,"
        + " open_deadline INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending', 'open')));");
      const rows = db.prepare("SELECT id, node_id AS nodeId, workspace_id AS workspaceId, pane_id AS paneId,"
        + " terminal_id AS terminalId, folder, label, opened_at AS openedAt, open_deadline AS openDeadline, state FROM terminals").all();
      this.#rows = new Map(rows.map((row) => [row.id as string, row as unknown as TerminalRow]));
      this.#db = db;
      if (this.#loadFailureLogged) this.#changed();
      this.#loadFailureLogged = false;
    } catch (error: unknown) {
      db?.close();
      if (!this.#loadFailureLogged) {
        diagnostics(`Terminal record unreadable at ${path}: ${causeOf(error)}. Only the operator can reach panes until it loads.`);
      }
      this.#loadFailureLogged = true;
    }
    return this.#db;
  }

  /** Called after the recorded panes change, or the record can be read again. */
  public onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Deferred: a change can be found while a frame is being filtered. */
  #changed(): void {
    queueMicrotask(() => { for (const listener of [...this.#listeners]) listener(); });
  }

  #save(db: DatabaseSync, row: TerminalRow): void {
    db.prepare("INSERT OR REPLACE INTO terminals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(row.id, row.nodeId,
      row.workspaceId, row.paneId, row.terminalId, row.folder, row.label, row.openedAt, row.openDeadline, row.state);
  }

  /** Throws when the row cannot be written: a terminal without a row must not be opened. */
  public insertPending(input: Pick<TerminalRow, "id" | "nodeId" | "folder" | "label" | "openDeadline">): void {
    const db = this.#load();
    if (db === undefined) throw new Error("Terminal record unreadable");
    const row: TerminalRow = { ...input, openedAt: (this.#options.nowMs ?? Date.now)(), state: "pending",
      workspaceId: null, paneId: null, terminalId: null };
    this.#save(db, row);
    this.#rows.set(row.id, row);
    this.#changed();
  }

  /** For an open that never left the sidecar; one that was sent leaves only through a list. */
  public discardPending(id: string): void {
    if (this.#rows.get(id)?.state === "pending") this.#delete(id);
  }

  public markOpen(id: string, { workspaceId, paneId, terminalId }: TerminalOpenActionResult): void {
    const db = this.#load();
    const row = this.#rows.get(id);
    if (db === undefined || row === undefined) return;
    const open: TerminalRow = { ...row, state: "open", workspaceId, paneId, terminalId };
    // Memory first: the protection holds even when the write fails.
    this.#rows.set(id, open);
    this.#changed();
    try { this.#save(db, open); }
    catch (error: unknown) { this.#options.diagnostics(`Terminal record write failed: ${causeOf(error)}`); }
  }

  /** The connector has answered, so any list asked from now on settles the pending row. */
  public endOpen(id: string): void {
    const db = this.#load();
    const row = this.#rows.get(id);
    if (db === undefined || row?.state !== "pending") return;
    const ended: TerminalRow = { ...row, openDeadline: 0 };
    this.#rows.set(id, ended);
    try { this.#save(db, ended); }
    catch (error: unknown) { this.#options.diagnostics(`Terminal record write failed: ${causeOf(error)}`); }
  }

  #delete(id: string): void {
    try {
      this.#load()?.prepare("DELETE FROM terminals WHERE id = ?").run(id);
      this.#rows.delete(id);
      this.#changed();
    } catch (error: unknown) {
      this.#options.diagnostics(`Terminal record delete failed: ${causeOf(error)}`);
    }
  }

  /** Undefined means the record could not be read, which is not the same as holding no rows. */
  public rows(nodeId?: string): readonly TerminalRow[] | undefined {
    if (this.#load() === undefined) return undefined;
    return [...this.#rows.values()].filter((row) => nodeId === undefined || row.nodeId === nodeId);
  }

  /** `asked` and `startedAt` are from before the list was sent, so a newer row is left alone. */
  public applyList(asked: readonly TerminalRow[], startedAt: number, result: TerminalListActionResult,
    occupied: (paneId: string, terminalId: string) => boolean = () => false): void {
    for (const before of asked) {
      const row = this.#rows.get(before.id);
      if (row === undefined) continue;
      const marker = result.terminals.find((terminal) => terminal.id === row.id);
      if (row.state === "pending") {
        if (marker !== undefined) this.markOpen(row.id, marker);
        else if (startedAt > before.openDeadline) this.#delete(row.id);
        continue;
      }
      const answer = result.panes.find((entry) => entry.paneId === row.paneId);
      if (answer?.movedTo !== undefined) {
        this.markOpen(row.id, { ...answer.movedTo, terminalId: row.terminalId });
        continue;
      }
      const pane = answer?.state;
      if (marker === undefined) {
        // "replaced" is a restarted Herdr: the shell may be the same one, so only "gone" removes a row.
        // A row the feed still holds would reach everyone once its pane is no longer recorded.
        if (pane === "gone" && !occupied(row.paneId, row.terminalId)) this.#delete(row.id);
      } else if (pane === "replaced" && marker.paneId === row.paneId && marker.workspaceId === row.workspaceId) {
        this.markOpen(row.id, marker);
      }
    }
  }

  public close(): void {
    this.#closed = true;
    this.#db?.close();
    this.#db = undefined;
  }
}

type Feed = Pick<FeedConsumer, "subscribe" | "getRoster" | "getFeedStatuses" | "locateSession" | "locateOccurrence" | "lookupKillTarget">;

export type TerminalProtectionOptions = Readonly<{
  record: TerminalRecord;
  feed: Feed;
  authority: Pick<MachineAuthorityRegistry, "dispatch" | "onFenceAcknowledged">;
  holdsLiveOperator: (ownerId: string) => boolean;
  diagnostics: (message: string) => void;
  /** The budget of one list, and the wait before a machine with a pending row is asked again. */
  listDeadlineMs: number;
  nowMs?: (() => number) | undefined;
  /** Returns its own cancel. */
  timer?: FenceReadinessTimer | undefined;
}>;

/** Every field by which a client message can name a pane, whatever its type. */
type PaneNames = Readonly<{
  nodeId?: string; paneId?: string; sessionId?: string; occurrenceId?: string; agentId?: string;
  callerPaneId?: string;
  parentAgentId?: string | null; parentNodeId?: string | null;
  senderRef?: Readonly<{ kind: "pane" | "cairn" | "session"; value: string }>;
  operation?: Readonly<{ pane?: string; occurrenceId?: string; ref?: Readonly<{ node: string }> }>;
}>;

type FeedShown = Pick<AgentStateMessage, "agentId" | "sessionId" | "paneId" | "occurrenceId">
  & { nodeId: string; operatorOnly: boolean };

export type FeedView = Readonly<{
  deliver: (nodeId: string, message: AgentFeedMessage["message"]) => void;
  close: () => void;
}>;

export type PaneRefusal = Readonly<{ code: "unauthorized" | "not-found"; message: string }>;

/** What an ask's run says about the terminal opened for it. */
type RunHolds = Readonly<{ holds: (terminalId: string) => boolean; mayClose: (terminalId: string) => boolean }>;

export class TerminalProtection {
  readonly #options: TerminalProtectionOptions;
  #runs: RunHolds | undefined;
  /** Machines with a list in flight, and the one that follows it when another was asked for meanwhile. */
  readonly #listing = new Map<string, { done: Promise<boolean>; next?: Promise<boolean> }>();
  /** The repeat waiting for each machine that has a pending row. */
  readonly #repeats = new Map<string, () => void>();

  public constructor(options: TerminalProtectionOptions) {
    this.#options = options;
    // A machine's feed opens before its fence is acknowledged, and a list sent in between is refused.
    options.authority.onFenceAcknowledged((nodeId) => { void this.reconcile(nodeId); });
    // The last agent leaving a recorded pane is what lets a kept record row go.
    options.feed.subscribe(({ nodeId, message }) => {
      if (message.type === "agent.gone"
        // By terminal ID too: after a move the feed can still have held the agent at the old pane.
        && options.record.rows(nodeId)?.some((row) => row.paneId === message.paneId || row.terminalId === message.agentId)) {
        void this.reconcile(nodeId);
      } else if (message.type === "agent.state"
        // A terminal shown away from its recorded pane has moved: the row follows, for the operator's own messages.
        && options.record.rows(nodeId)?.some((row) => row.terminalId === message.agentId && row.paneId !== message.paneId)) {
        void this.reconcile(nodeId);
      }
    });
  }

  /** Nothing else is sure to ask while an open's pane is unknown, so the machine is asked until it is. */
  #repeatWhilePending(nodeId: string, connected: boolean): void {
    this.#repeats.get(nodeId)?.();
    this.#repeats.delete(nodeId);
    // A machine that is not connected is asked once its fence is acknowledged again.
    if (!connected || this.#options.record.rows(nodeId)?.some((row) => row.state === "pending") !== true) return;
    const timer = this.#options.timer ?? unrefTimer;
    this.#repeats.set(nodeId, timer(() => { void this.reconcile(nodeId); }, this.#options.listDeadlineMs));
  }

  /** The one check for a request: the refusal to send, or undefined to let it through. */
  public requestRefusal(message: ClientMessage, context: RouterHandlerContext): PaneRefusal | undefined {
    if (isLiveOperator(context)) {
      if (message.type === "agent.feed.subscribe") {
        for (const nodeId of new Set(this.#options.record.rows()?.map((row) => row.nodeId))) void this.reconcile(nodeId);
      }
      return undefined;
    }
    const names = message as PaneNames & ClientMessage;
    // Saved conversations name no pane, so nothing below could tell a terminal's from another.
    if (message.type === "agent.sessions.list") {
      this.#options.diagnostics(`Refused ${message.type} from a non-operator: saved sessions are the operator's`);
      return { code: "unauthorized", message: "Operator sign-in required" };
    }
    const rows = this.#options.record.rows();
    const refused = (reason: string, refusal?: PaneRefusal): PaneRefusal => {
      this.#options.diagnostics(`Refused ${message.type} from a non-operator: ${reason}`);
      return refusal ?? { code: "unauthorized", message: rows === undefined ? "Terminal record unreadable" : "Operator sign-in required" };
    };
    // A name that resolves to nothing is unknown, not clear, while the record cannot be read.
    if (rows === undefined) return namesAPane(names) ? refused("terminal record unreadable") : undefined;
    const hit = this.#targets(names, context)
      .find((target) => this.#terminalPane(rows, target.nodeId, target.paneId));
    if (hit !== undefined) {
      void this.reconcile(hit.nodeId);
      return refused(`pane ${hit.paneId} on ${hit.nodeId} is a plain terminal`);
    }
    if (message.type === "pane.attach" && "sessionId" in message
      && this.#options.feed.locateSession(message.nodeId, message.sessionId)?.paneId !== message.paneId) {
      return refused(`session is not listed in pane ${message.paneId}`,
        { code: "not-found", message: `Session ${message.sessionId} is not present in pane ${message.paneId}` });
    }
    return undefined;
  }

  #targets(message: PaneNames, context: RouterHandlerContext): { nodeId: string; paneId: string }[] {
    const { feed } = this.#options;
    const nodeId = message.nodeId ?? context.laneNodeId ?? context.nodeIdDefault;
    const { sessionId, senderRef, parentAgentId, operation } = message;
    const occurrence = (node: string, id: string | undefined) => id === undefined ? undefined
      : { nodeId: node, paneId: feed.locateOccurrence(node, id)?.paneId };
    const found = [
      { nodeId, paneId: message.paneId },
      { nodeId: context.laneNodeId ?? context.nodeIdDefault, paneId: message.callerPaneId },
      { nodeId, paneId: sessionId === undefined ? undefined : feed.locateSession(nodeId, sessionId)?.paneId },
      occurrence(nodeId, message.occurrenceId),
      // A lease is also claimed by the key an agent without a session is held on.
      occurrence(nodeId, sessionId?.startsWith(OCCURRENCE_LEASE_KEY_PREFIX) === true
        ? sessionId.slice(OCCURRENCE_LEASE_KEY_PREFIX.length) : undefined),
      occurrence(operation?.ref?.node ?? nodeId, operation?.occurrenceId),
      { nodeId, paneId: message.agentId === undefined ? undefined : feed.lookupKillTarget(nodeId, message.agentId)?.paneId },
      { nodeId, paneId: operation?.pane },
    ].flatMap((target) => target?.paneId === undefined ? [] : [{ nodeId: target.nodeId, paneId: target.paneId }]);
    if (senderRef === undefined && parentAgentId == null && operation?.pane === undefined) return found;
    const roster = feed.getRoster();
    const add = (entry: (typeof roster)[number]) => found.push({ nodeId: entry.nodeId, paneId: entry.message.paneId });
    if (senderRef !== undefined) {
      const senderNode = context.laneNodeId ?? nodeId;
      const paneId = senderRef.kind === "pane" ? senderRef.value
        : resolveSenderOnNode(roster, senderNode, senderRef)?.entry.message.paneId;
      if (paneId !== undefined) found.push({ nodeId: senderNode, paneId });
    }
    for (const entry of roster) {
      // An ask names its pane by ID or by agent name, as the ask store resolves it.
      if (operation?.pane !== undefined && entry.nodeId === nodeId && namesAgent(entry.message, operation.pane)) add(entry);
      if (parentAgentId == null || (message.parentNodeId != null && entry.nodeId !== message.parentNodeId)) continue;
      if (entry.message.cairnAgentId === parentAgentId || entry.message.agentId === parentAgentId) add(entry);
    }
    return found;
  }

  /** Whether the feed still has an agent in a row's pane, or one with its terminal ID anywhere on the machine. */
  #occupied(nodeId: string, paneId: string, terminalId: string): boolean {
    return this.#options.feed.getRoster().some((entry) => entry.nodeId === nodeId
      && (entry.message.paneId === paneId || entry.message.agentId === terminalId));
  }

  /**
   * A row names the pane, or the agent there runs in a row's terminal: a feed row's agentId is its terminal ID.
   * A feed message passes its own agentId, so that the answer does not wait for the roster.
   */
  #terminalPane(rows: readonly TerminalRow[], nodeId: string, paneId: string, agentId?: string): boolean {
    const agents = agentId !== undefined ? [agentId] : this.#options.feed.getRoster()
      .filter((entry) => entry.nodeId === nodeId && entry.message.paneId === paneId).map((entry) => entry.message.agentId);
    return rows.some((row) => row.nodeId === nodeId
      && (row.paneId === paneId || (row.terminalId !== null && agents.includes(row.terminalId))));
  }

  /** Whether what runs in a pane is kept from everyone but the operator; an unreadable record keeps all of it. */
  public hidesPane(nodeId: string, paneId: string, agentId?: string): boolean {
    const rows = this.#options.record.rows(nodeId);
    return rows === undefined || this.#terminalPane(rows, nodeId, paneId, agentId);
  }

  /** Whether a lease frame names an agent in a terminal. An agent that cannot be found may be one. */
  public hidesLease({ nodeId, sessionId }: LeaseKey): boolean {
    const { feed, record } = this.#options;
    const occurrenceId = occurrenceIdFromLeaseKey({ nodeId, sessionId });
    const paneId = occurrenceId === undefined ? feed.locateSession(nodeId, sessionId)?.paneId
      : feed.locateOccurrence(nodeId, occurrenceId)?.paneId;
    return paneId === undefined ? record.rows(nodeId)?.length !== 0 : this.hidesPane(nodeId, paneId);
  }

  /**
   * One feed subscription as its caller may see it, remembering only what it was shown: a row that
   * becomes hidden is taken back with agent.gone. While the record is unreadable the machine's feed
   * reads as unavailable instead, so that nobody takes a removal to mean an agent ended.
   */
  public feedView(context: RouterHandlerContext, send: (message: ServerMessage) => void): FeedView {
    const { record, feed } = this.#options;
    const shown = new Map<string, FeedShown>();
    const toldUnreadable = new Map<string, boolean>();
    const unreadable = (nodeId: string) => !isLiveOperator(context) && record.rows(nodeId) === undefined;
    const hidden = (nodeId: string, paneId: string, agentId: string) =>
      !isLiveOperator(context) && this.hidesPane(nodeId, paneId, agentId);
    /** Takes back a row that was public; one sent with its pane already hidden went to an operator, and stays. */
    const takeBack = (key: string): void => {
      const row = shown.get(key);
      if (row === undefined || row.operatorOnly) return;
      shown.delete(key);
      const { operatorOnly, ...gone } = row;
      void operatorOnly;
      send({ type: "agent.gone", ...gone, reason: "snapshot-absent" });
    };
    const sync = (machine: string): void => {
      for (const { nodeId, message } of feed.getRoster()) {
        if (nodeId !== machine) continue;
        const sent = shown.has(JSON.stringify([nodeId, message.occurrenceId]));
        if (sent === hidden(nodeId, message.paneId, message.agentId)) deliver(nodeId, message);
      }
    };
    const deliverStatus = (nodeId: string, message: Extract<Parameters<FeedView["deliver"]>[1], { type: "agent.feed.status" }>): void => {
      const closed = unreadable(nodeId);
      const recovered = !closed && toldUnreadable.get(nodeId) === true;
      toldUnreadable.set(nodeId, closed);
      // Rows first, then the status, as a new subscription is answered.
      if (recovered) sync(nodeId);
      // A client drops a machine's rows when its feed is lost and regained, so none of them count as shown.
      if (closed || message.status === "feed-unavailable") {
        for (const [key, row] of shown) if (row.nodeId === nodeId) shown.delete(key);
      }
      send(closed ? { ...message, nodeId, status: "feed-unavailable", reason: "Terminal record unreadable" } : { ...message, nodeId });
    };
    const deliver: FeedView["deliver"] = (nodeId, message) => {
      if (message.type === "agent.feed.status") {
        deliverStatus(nodeId, message);
        return;
      }
      const key = JSON.stringify([nodeId, message.occurrenceId]);
      if (message.type === "agent.gone") {
        if (shown.delete(key) || (!unreadable(nodeId) && !hidden(nodeId, message.paneId, message.agentId))) send({ ...message, nodeId });
        return;
      }
      if (unreadable(nodeId)) return;
      if (hidden(nodeId, message.paneId, message.agentId)) {
        takeBack(key);
        return;
      }
      const { agentId, sessionId, paneId, occurrenceId } = message;
      shown.set(key, { nodeId, agentId, sessionId, paneId, occurrenceId, operatorOnly: this.hidesPane(nodeId, paneId, agentId) });
      send({ ...message, nodeId });
    };
    const stop = record.onChange(() => {
      // An operator's shown rows are marked, so an expired sign-in does not take them back.
      if (isLiveOperator(context)) {
        for (const row of shown.values()) row.operatorOnly = this.hidesPane(row.nodeId, row.paneId, row.agentId);
        return;
      }
      for (const status of feed.getFeedStatuses()) {
        const { nodeId } = status;
        if (toldUnreadable.has(nodeId) && toldUnreadable.get(nodeId) !== unreadable(nodeId)) deliver(nodeId, status.message);
        else if (!unreadable(nodeId)) sync(nodeId);
      }
    });
    return { deliver, close: stop };
  }

  public useRunHolds(runs: RunHolds): void {
    this.#runs = runs;
  }

  /** The same rule again as a write is sent, for work queued or delayed past the request check. */
  public writeAllowed(nodeId: string, paneId: string, ownerId: string, action: string): boolean {
    const row = this.#options.record.rows(nodeId)?.find((candidate) => candidate.paneId === paneId);
    if (row !== undefined && this.#runs !== undefined) {
      // Its own run closes it with no operator left; until the run's line is out nobody types into it.
      if (action === "terminal.close") { if (this.#runs.mayClose(row.id)) return true; }
      else if (action !== "terminal.run" && this.#runs.holds(row.id)) return false;
    }
    return this.#options.holdsLiveOperator(ownerId) || this.paneOpenToOthers(nodeId, paneId, "a write");
  }

  /** Whether someone who is not an operator may act on a pane; an unreadable record says no. */
  public paneOpenToOthers(nodeId: string, paneId: string, use: string): boolean {
    const rows = this.#options.record.rows(nodeId);
    if (rows !== undefined && !this.#terminalPane(rows, nodeId, paneId)) return true;
    this.#options.diagnostics(`Refused ${use} to pane ${paneId} on ${nodeId}: `
      + (rows === undefined ? "terminal record unreadable" : "it is a plain terminal"));
    // Deferred: a write is checked from inside dispatch, which the list goes through too.
    queueMicrotask(() => { void this.reconcile(nodeId); });
    return false;
  }

  /** Asks the machine what became of its recorded terminals; only a successful answer changes rows, and resolves true. */
  public reconcile(nodeId: string): Promise<boolean> {
    const running = this.#listing.get(nodeId);
    if (running !== undefined) {
      running.next ??= running.done.then(() => this.reconcile(nodeId));
      return running.next;
    }
    const listing = { done: Promise.resolve(false) };
    this.#listing.set(nodeId, listing);
    listing.done = this.#list(nodeId).finally(() => { this.#listing.delete(nodeId); });
    return listing.done;
  }

  async #list(nodeId: string): Promise<boolean> {
    const { record, authority, diagnostics, listDeadlineMs, nowMs = Date.now } = this.#options;
    const asked = record.rows(nodeId) ?? [];
    if (asked.length === 0) return true;
    const reportFailure = (reason: string) => diagnostics(`Terminal list on ${nodeId} failed: ${reason}`);
    let connected = true;
    let listed = false;
    try {
      const startedAt = nowMs();
      const panes: TerminalPaneRef[] = asked.flatMap((row) => row.state === "open"
        ? [{ paneId: row.paneId, terminalId: row.terminalId }] : []);
      const outcome = authority.dispatch(nodeId,
        { sessionKey: { nodeId, sessionId: "terminal.list" }, ownerId: "terminal.list", epoch: 0 },
        "terminal.list", { panes }, { deadline: Deadline.after(listDeadlineMs, monotonicNowMs), mutation: false });
      if (outcome.kind === "refused") {
        connected = outcome.reason !== "not-connected";
        reportFailure(outcome.reason);
      }
      else {
        const { settlement } = await outcome.settled;
        if (settlement.outcome === "ok") {
          record.applyList(asked, startedAt, settlement.result, (paneId, terminalId) => this.#occupied(nodeId, paneId, terminalId));
          listed = true;
        }
        else if (settlement.outcome === "unsupported") reportFailure(`Update ${PRODUCT_NAME} on ${nodeId}`);
        else reportFailure(settlement.outcome === "unknown" ? settlement.cause : reasonCode(settlement.reason));
      }
    } catch (error: unknown) {
      reportFailure(causeOf(error));
    }
    this.#repeatWhilePending(nodeId, connected);
    return listed;
  }
}

const unrefTimer: FenceReadinessTimer = (callback, delayMs) => {
  const timeout = setTimeout(callback, delayMs);
  timeout.unref();
  return () => { clearTimeout(timeout); };
};

/** A connector's refusal reason is a code, or an object that carries one. */
const reasonCode = (reason: unknown): string => typeof reason === "string" ? reason : (reason as { code: string }).code;

/** Whether a message names a pane at all, whether or not the name resolves. */
function namesAPane({ paneId, callerPaneId, sessionId, occurrenceId, agentId, parentAgentId, senderRef, operation }: PaneNames): boolean {
  return [paneId, callerPaneId, sessionId, occurrenceId, agentId, parentAgentId, senderRef, operation?.pane, operation?.occurrenceId]
    .some((name) => name != null);
}
