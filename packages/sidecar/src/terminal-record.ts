import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import type { ClientMessage } from "@cairn/contract";
import type { TerminalListActionResult, TerminalOpenActionResult, TerminalPaneRef } from "@cairn/contract/fleet";
import { isLiveOperator } from "./access/index.ts";
import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { FeedConsumer } from "./feed/consumer.ts";
import type { RouterHandlerContext } from "./router/router.ts";
import { resolveSenderOnNode } from "./sender-identity.ts";

/** Ask-answer delivery mints its lease owner with this; no caller can choose an owner ID. */
export const ASK_ANSWER_OWNER_PREFIX = "ask-answer:";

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

/** Open plain terminals, held in memory and written through to SQLite; the rows protect their panes. */
export class TerminalRecord {
  readonly #options: TerminalRecordOptions;
  #db: DatabaseSync | undefined;
  #rows = new Map<string, TerminalRow>();
  #loadFailureLogged = false;
  #closed = false;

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
  }

  public markOpen(id: string, { workspaceId, paneId, terminalId }: TerminalOpenActionResult): void {
    const db = this.#load();
    const row = this.#rows.get(id);
    if (db === undefined || row === undefined) return;
    const open: TerminalRow = { ...row, state: "open", workspaceId, paneId, terminalId };
    // Memory first: the protection holds even when the write fails.
    this.#rows.set(id, open);
    try { this.#save(db, open); }
    catch (error: unknown) { this.#options.diagnostics(`Terminal record write failed: ${causeOf(error)}`); }
  }

  #delete(id: string): void {
    try {
      this.#load()?.prepare("DELETE FROM terminals WHERE id = ?").run(id);
      this.#rows.delete(id);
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
  public applyList(asked: readonly TerminalRow[], startedAt: number, result: TerminalListActionResult): void {
    for (const before of asked) {
      const row = this.#rows.get(before.id);
      if (row === undefined) continue;
      const marker = result.terminals.find((terminal) => terminal.id === row.id);
      if (row.state === "pending") {
        if (marker !== undefined) this.markOpen(row.id, marker);
        else if (startedAt > row.openDeadline) this.#delete(row.id);
        continue;
      }
      const pane = result.panes.find((entry) => entry.paneId === row.paneId)?.state;
      if (marker === undefined) {
        // "replaced" is a restarted Herdr: the shell may be the same one, so only "gone" removes a row.
        if (pane === "gone") this.#delete(row.id);
      } else if (pane === "replaced" && marker.paneId === row.paneId && marker.workspaceId === row.workspaceId) {
        this.markOpen(row.id, marker);
      }
    }
  }

  public removeMachine(nodeId: string): void {
    for (const row of this.rows(nodeId) ?? []) this.#delete(row.id);
  }

  /** A removal that failed before a restart is not remembered, so it is repeated at startup. */
  public keepMachines(fleet: ReadonlySet<string>): void {
    for (const row of this.rows() ?? []) if (!fleet.has(row.nodeId)) this.#delete(row.id);
  }

  public close(): void {
    this.#closed = true;
    this.#db?.close();
    this.#db = undefined;
  }
}

type Feed = Pick<FeedConsumer, "getRoster" | "locateSession" | "locateOccurrence" | "lookupKillTarget">;

export type TerminalProtectionOptions = Readonly<{
  record: TerminalRecord;
  feed: Feed;
  authority: Pick<MachineAuthorityRegistry, "dispatch">;
  holdsLiveOperator: (ownerId: string) => boolean;
  diagnostics: (message: string) => void;
  listDeadlineMs: number;
  nowMs?: (() => number) | undefined;
}>;

/** Every field by which a client message can name a pane, whatever its type. */
type PaneNames = Readonly<{
  nodeId?: string; paneId?: string; sessionId?: string; occurrenceId?: string; agentId?: string;
  parentAgentId?: string | null; parentNodeId?: string | null;
  senderRef?: Readonly<{ kind: "pane" | "cairn" | "session"; value: string }>;
  operation?: Readonly<{ pane?: string }>;
}>;

export class TerminalProtection {
  readonly #options: TerminalProtectionOptions;
  /** Machines with a list in flight; true when another trigger arrived meanwhile. */
  readonly #listing = new Map<string, boolean>();
  #listedForOperator = false;

  public constructor(options: TerminalProtectionOptions) {
    this.#options = options;
  }

  /** The one check for a request: the refusal to send, or undefined to let it through. */
  public requestRefusal(message: ClientMessage, context: RouterHandlerContext): string | undefined {
    if (isLiveOperator(context)) {
      // Rows left from before a restart are reconciled once someone is there to see them.
      if (message.type === "agent.feed.subscribe" && !this.#listedForOperator) {
        this.#listedForOperator = true;
        for (const row of this.#options.record.rows() ?? []) void this.reconcile(row.nodeId);
      }
      return undefined;
    }
    const targets = this.#targets(message as PaneNames & ClientMessage, context);
    const rows = this.#options.record.rows();
    const refused = (reason: string): string => {
      this.#options.diagnostics(`Refused ${message.type} from a non-operator: ${reason}`);
      return rows === undefined ? "Terminal record unreadable" : "Operator sign-in required";
    };
    if (targets.length === 0) return undefined;
    if (rows === undefined) return refused("terminal record unreadable");
    const hit = targets.find((target) => rows.some((row) => row.nodeId === target.nodeId && row.paneId === target.paneId));
    if (hit !== undefined) {
      void this.reconcile(hit.nodeId);
      return refused(`pane ${hit.paneId} on ${hit.nodeId} is a plain terminal`);
    }
    if (message.type === "pane.attach" && "sessionId" in message
      && this.#options.feed.locateSession(message.nodeId, message.sessionId)?.paneId !== message.paneId) {
      return refused(`session is not listed in pane ${message.paneId}`);
    }
    return undefined;
  }

  #targets(message: PaneNames, context: RouterHandlerContext): { nodeId: string; paneId: string }[] {
    const { feed } = this.#options;
    const nodeId = message.nodeId ?? context.laneNodeId ?? context.nodeIdDefault;
    const found = [
      message.paneId,
      message.operation?.pane,
      message.sessionId === undefined ? undefined : feed.locateSession(nodeId, message.sessionId)?.paneId,
      message.occurrenceId === undefined ? undefined : feed.locateOccurrence(nodeId, message.occurrenceId)?.paneId,
      message.agentId === undefined ? undefined : feed.lookupKillTarget(nodeId, message.agentId)?.paneId,
    ].flatMap((paneId) => paneId === undefined ? [] : [{ nodeId, paneId }]);
    const { senderRef, parentAgentId } = message;
    if (senderRef === undefined && parentAgentId == null) return found;
    const roster = feed.getRoster({ completedOnly: true });
    if (senderRef !== undefined) {
      const senderNode = context.laneNodeId ?? nodeId;
      const paneId = senderRef.kind === "pane" ? senderRef.value
        : resolveSenderOnNode(roster, senderNode, senderRef)?.entry.message.paneId;
      if (paneId !== undefined) found.push({ nodeId: senderNode, paneId });
    }
    if (parentAgentId != null) {
      for (const entry of roster) {
        if (message.parentNodeId != null && entry.nodeId !== message.parentNodeId) continue;
        if (entry.message.cairnAgentId === parentAgentId || entry.message.agentId === parentAgentId) {
          found.push({ nodeId: entry.nodeId, paneId: entry.message.paneId });
        }
      }
    }
    return found;
  }

  /** The same rule again as a write is sent, for work queued or delayed past the request check. */
  public writeAllowed(nodeId: string, paneId: string, ownerId: string): boolean {
    if (ownerId.startsWith(ASK_ANSWER_OWNER_PREFIX) || this.#options.holdsLiveOperator(ownerId)) return true;
    const rows = this.#options.record.rows(nodeId);
    if (rows !== undefined && !rows.some((row) => row.paneId === paneId)) return true;
    this.#options.diagnostics(`Refused a write to pane ${paneId} on ${nodeId}: `
      + (rows === undefined ? "terminal record unreadable" : "it is a plain terminal"));
    return false;
  }

  /** Asks the machine what became of its recorded terminals; only a successful answer changes rows. */
  public async reconcile(nodeId: string): Promise<void> {
    if (this.#listing.has(nodeId)) {
      this.#listing.set(nodeId, true);
      return;
    }
    const { record, authority, listDeadlineMs, nowMs = Date.now } = this.#options;
    const asked = record.rows(nodeId) ?? [];
    if (asked.length === 0) return;
    this.#listing.set(nodeId, false);
    try {
      const startedAt = nowMs();
      const panes: TerminalPaneRef[] = asked.flatMap((row) => row.state === "open"
        ? [{ paneId: row.paneId, terminalId: row.terminalId }] : []);
      const outcome = authority.dispatch(nodeId,
        { sessionKey: { nodeId, sessionId: "terminal.list" }, ownerId: "terminal.list", epoch: 0 },
        "terminal.list", { panes }, { deadline: Deadline.after(listDeadlineMs, monotonicNowMs), mutation: false });
      if (outcome.kind === "dispatched") {
        const { settlement } = await outcome.settled;
        if (settlement.outcome === "ok") record.applyList(asked, startedAt, settlement.result);
      }
    } catch (error: unknown) {
      this.#options.diagnostics(`Terminal list on ${nodeId} failed: ${causeOf(error)}`);
    }
    const again = this.#listing.get(nodeId) === true;
    this.#listing.delete(nodeId);
    if (again) await this.reconcile(nodeId);
  }
}
