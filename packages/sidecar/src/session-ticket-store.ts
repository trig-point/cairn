import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type { AgentStateMessage } from "@cairn/contract";
import type { FleetReading } from "./tracked-work-owners.ts";
import { writeTransaction } from "./tracked-work-store.ts";

const DAY_MS = 24 * 60 * 60_000;
export const SESSION_TICKET_LIMITS = Object.freeze({
  /** How far a stored last-seen time may lag behind an agent that is still listed. */
  lastSeenLagMs: 60_000,
  keepMs: 90 * DAY_MS,
  deleteEveryMs: DAY_MS,
});

type TicketReading = Readonly<{ kind: "ticket"; key: string }> | Readonly<{ kind: "none" | "unknown" }>;
/** One session on one ticket. A null `sessionId` is an agent that has not reported a session. */
export type SessionTicketRow = Readonly<{
  nodeId: string; agentKind: string | null; sessionId: string | null; name: string | null; reading: TicketReading; firstSeenMs: number; lastSeenMs: number;
}>;
export type SessionTicketRows = Readonly<{ kind: "read"; rows: readonly SessionTicketRow[] }> | Readonly<{ kind: "unavailable" }>;
/** `open` says that the session was still on the ticket when its machine was last heard. `lastSeenMs` may lag by `lastSeenLagMs`. */
export type TicketSessions = Readonly<{ kind: "read"; sessions: readonly Readonly<{ key: string; nodeId: string; sessionId: string | null; open: boolean; lastSeenMs: number }>[] }> | Readonly<{ kind: "unavailable" }>;
type SessionTicketStoreOptions = Readonly<{ path: string; onDiagnostic?: ((message: string, error: unknown) => void) | undefined }>;

type Sighting = Readonly<{ nodeId: string; agentId: string; agentKind: string | null; sessionId: string | null; name: string | null; reading: TicketReading }>;
/** `seq` orders the rows, so the newest is right even after the clock steps back. `savedMs` is the stored last-seen time. */
type Row = { -readonly [Field in keyof SessionTicketRow]: SessionTicketRow[Field] } & { readonly seq: number; agentId: string; savedMs: number | undefined };

const SCHEMA_VERSION = 1;
const SCHEMA = `
  CREATE TABLE session_tickets (
    seq INTEGER PRIMARY KEY, node_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_kind TEXT, session_id TEXT, name TEXT,
    reading TEXT NOT NULL CHECK (reading IN ('ticket', 'none', 'unknown')), ticket_key TEXT,
    first_seen_ms INTEGER NOT NULL, last_seen_ms INTEGER NOT NULL,
    CHECK ((reading = 'ticket') = (ticket_key IS NOT NULL))
  ) STRICT;
  CREATE INDEX session_tickets_by_ticket ON session_tickets (ticket_key);
  CREATE INDEX session_tickets_by_session ON session_tickets (session_id);
  PRAGMA user_version = ${SCHEMA_VERSION};
`;
const SAVE = `INSERT INTO session_tickets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (seq) DO UPDATE SET agent_id = excluded.agent_id, agent_kind = excluded.agent_kind, session_id = excluded.session_id,
    name = excluded.name, last_seen_ms = excluded.last_seen_ms`;

const OF_TICKETS = "ticket_key IN (SELECT value FROM json_each(?))";
const ticketList = (keys: readonly string[]): string => JSON.stringify(keys.map((key) => key.toUpperCase()));
const ticketKeyOf = ({ reading }: Row): string => (reading.kind === "ticket" ? reading.key : "");

const sameReading = (left: TicketReading, right: TicketReading): boolean =>
  left.kind === right.kind && (left.kind !== "ticket" || right.kind !== "ticket" || left.key === right.key);
const sessionKey = ({ nodeId, agentKind, sessionId }: Sighting | Row): string => JSON.stringify([nodeId, agentKind, sessionId]);
const agentKey = ({ nodeId, agentId }: Sighting | Row): string => JSON.stringify([nodeId, agentId]);

/** A ticket is only ever set on a Cairn agent ID, so an agent proved to have none has no ticket. A lane with an ID and no stamp may have an unread one. */
function readingOf({ ticket, cairnAgentIdStatus }: AgentStateMessage, stamps: boolean): TicketReading {
  if (!stamps) return { kind: "unknown" };
  if (ticket?.status === "known") return { kind: "ticket", key: ticket.key.toUpperCase() };
  return { kind: cairnAgentIdStatus === "none" ? "none" : "unknown" };
}

function rowOf(stored: Record<string, SQLOutputValue>): Row {
  const text = (value: SQLOutputValue | undefined) => (typeof value === "string" ? value : null);
  const { reading } = stored;
  return {
    seq: Number(stored.seq), nodeId: String(stored.node_id), agentId: String(stored.agent_id), agentKind: text(stored.agent_kind),
    sessionId: text(stored.session_id), name: text(stored.name),
    reading: reading === "ticket" ? { kind: "ticket", key: String(stored.ticket_key) } : { kind: reading === "none" ? "none" : "unknown" },
    firstSeenMs: Number(stored.first_seen_ms), lastSeenMs: Number(stored.last_seen_ms), savedMs: Number(stored.last_seen_ms),
  };
}

/**
 * Which agent session worked on which ticket, and from when to when, in its own file beside the host's others.
 *
 * It sees only what the agent lists hold when a pass runs: a session shorter than one interval may be missed,
 * and a stored last-seen time may be a minute early after a host stop. The rows are kept in memory and the file follows,
 * so a write that fails is repeated by the next pass with its own times. No method throws.
 */
export class SessionTicketStore {
  readonly #path: string;
  readonly #onDiagnostic: SessionTicketStoreOptions["onDiagnostic"];
  #database: DatabaseSync | undefined;
  #closed = false;
  #reported = new Set<string>();
  #lastSeq = 0;
  #deletedAtMs: number | undefined;
  /** The newest row of each session, and the newest row each agent was last seen on. */
  #bySession = new Map<string, Row>();
  #byAgent = new Map<string, Row>();
  /** Confirmed ticket changes, by agent: each holds only while the list still shows what it showed before, in that session. */
  readonly #confirmed = new Map<string, Readonly<{ nodeId: string; sessionId: string | null; before: TicketReading; reading: TicketReading }>>();
  /** Per machine, the rows its last current list showed. */
  readonly #listed = new Map<string, ReadonlySet<Row>>();
  readonly #unsaved = new Set<Row>();
  readonly #removed = new Set<number>();

  public constructor(options: SessionTicketStoreOptions) {
    this.#path = options.path;
    this.#onDiagnostic = options.onDiagnostic;
  }

  /** One pass over the lists the host holds. A machine without a current list changes nothing. */
  public record({ roster, stamping }: FleetReading, nowMs: number): void {
    if (this.#open() === undefined) return;
    // An empty list counts as current only from a machine that stamps; on another one the last-seen time may stay a minute early.
    for (const nodeId of new Set([...stamping, ...roster.map((agent) => agent.nodeId)])) {
      const sightings = roster.filter((agent) => agent.nodeId === nodeId).map(({ message }): Sighting => ({
        nodeId, agentId: message.agentId, agentKind: message.agentKind ?? null, sessionId: message.sessionId,
        name: message.agentName ?? message.restoredName ?? null, reading: readingOf(message, stamping.has(nodeId)),
      }));
      this.#forgetEnded(nodeId, sightings);
      const seen = this.#seenOn(sightings.map((sighting) => this.#kept(sighting)), nowMs);
      for (const row of this.#listed.get(nodeId) ?? []) if (!seen.has(row) && row.lastSeenMs !== row.savedMs) this.#unsaved.add(row);
      this.#listed.set(nodeId, seen);
    }
    this.#save(nowMs);
  }

  /** A ticket change the agent's machine confirmed, saved now so that one shorter than a pass is not missed. */
  public confirmed(agent: Readonly<{ nodeId: string; message: AgentStateMessage }>, ticket: string | undefined, nowMs: number): void {
    if (this.#open() === undefined) return;
    const { nodeId, message } = agent;
    const reading: TicketReading = ticket === undefined ? { kind: "unknown" } : { kind: "ticket", key: ticket.toUpperCase() };
    const key = agentKey({ nodeId, agentId: message.agentId } as Sighting);
    this.#confirmed.set(key, { nodeId, sessionId: message.sessionId, before: readingOf(message, true), reading });
    const seen = this.#seenOn([{ nodeId, agentId: message.agentId, agentKind: message.agentKind ?? null, sessionId: message.sessionId,
      name: message.agentName ?? message.restoredName ?? null, reading }], nowMs);
    const listed = this.#listed.get(nodeId);
    // In place of the agent's old row, so the session reads as open at once.
    if (listed !== undefined) {
      const others = new Set(listed);
      for (const row of listed) {
        if (row.agentId !== message.agentId) continue;
        others.delete(row);
        // It leaves the listed rows here, so a time not written yet is written now.
        if (row.lastSeenMs !== row.savedMs) this.#unsaved.add(row);
      }
      this.#listed.set(nodeId, new Set([...others, ...seen]));
    }
    this.#save(nowMs);
  }

  /** A change that may or may not have happened: the list decides from here. */
  public unconfirmed({ nodeId, message }: Readonly<{ nodeId: string; message: Pick<AgentStateMessage, "agentId"> }>): void {
    this.#confirmed.delete(agentKey({ nodeId, agentId: message.agentId } as Sighting));
  }

  #forgetEnded(nodeId: string, sightings: readonly Sighting[]): void {
    const listed = new Set(sightings.map(agentKey));
    for (const [key, confirmed] of this.#confirmed) if (confirmed.nodeId === nodeId && !listed.has(key)) this.#confirmed.delete(key);
  }

  #kept(sighting: Sighting): Sighting {
    const confirmed = this.#confirmed.get(agentKey(sighting));
    if (confirmed === undefined) return sighting;
    const sameSession = confirmed.sessionId === null || confirmed.sessionId === sighting.sessionId;
    if (!sameSession || !sameReading(confirmed.before, sighting.reading)) {
      this.#confirmed.delete(agentKey(sighting));
      return sighting;
    }
    // Confirmed before the agent had a session: the first one seen is its own.
    if (confirmed.sessionId === null) this.#confirmed.set(agentKey(sighting), { ...confirmed, sessionId: sighting.sessionId });
    return { ...sighting, reading: confirmed.reading };
  }

  /** Every row of these tickets, oldest first. */
  public forTickets(keys: readonly string[]): SessionTicketRows {
    return this.#read(OF_TICKETS, ticketList(keys));
  }

  /** Where these tickets had sessions. */
  public sessionsOf(keys: readonly string[]): TicketSessions {
    const rows = this.#rows(OF_TICKETS, ticketList(keys));
    if (rows === undefined) return { kind: "unavailable" };
    const lastHeard = new Map<string, number>();
    for (const { nodeId, lastSeenMs } of [...this.#bySession.values(), ...this.#byAgent.values()]) lastHeard.set(nodeId, Math.max(lastSeenMs, lastHeard.get(nodeId) ?? 0));
    return { kind: "read", sessions: rows.map((row) => ({ key: ticketKeyOf(row), nodeId: row.nodeId, sessionId: row.sessionId, open: this.#wasOpen(row, lastHeard.get(row.nodeId) ?? 0), lastSeenMs: row.lastSeenMs })) };
  }

  #wasOpen(row: Row, lastHeardMs: number): boolean {
    const newest = (row.sessionId === null ? this.#byAgent.get(agentKey(row)) : this.#bySession.get(sessionKey(row))) ?? row;
    // A newer reading that is unknown does not prove that the session left the ticket.
    if (newest.seq !== row.seq && newest.reading.kind !== "unknown") return false;
    const listed = this.#listed.get(row.nodeId);
    // After a host restart only the stored times tell, and those may lag.
    return listed === undefined ? lastHeardMs - newest.lastSeenMs <= 2 * SESSION_TICKET_LIMITS.lastSeenLagMs : [...listed].some(({ seq }) => seq === newest.seq);
  }

  /** Every row of one session on any machine, oldest first. */
  public forSession(sessionId: string): SessionTicketRows {
    return this.#read("session_id = ?", sessionId);
  }

  public close(): void {
    this.#closed = true;
    this.#database?.close();
    this.#database = undefined;
  }

  #seenOn(sightings: readonly Sighting[], nowMs: number): ReadonlySet<Row> {
    const seen = new Set<Row>();
    const sessions = new Map<string, [Sighting, ...Sighting[]]>();
    for (const sighting of sightings) {
      if (sighting.sessionId === null) {
        const row = this.#byAgent.get(agentKey(sighting));
        seen.add(row?.sessionId === null && sameAgent(row, sighting) ? this.#extend(row, sighting, nowMs) : this.#begin(sighting, nowMs));
        continue;
      }
      const together = sessions.get(sessionKey(sighting));
      if (together === undefined) sessions.set(sessionKey(sighting), [sighting]);
      else together.push(sighting);
    }
    for (const agents of sessions.values()) {
      agents.sort((left, right) => (left.agentId < right.agentId ? -1 : 1));
      const [first] = agents;
      const agreed = agents.every(({ reading }) => sameReading(reading, first.reading));
      seen.add(this.#seeSession(agreed ? first : { ...first, reading: { kind: "unknown" } }, agents, nowMs));
    }
    return seen;
  }

  #seeSession(sighting: Sighting, agents: readonly Sighting[], nowMs: number): Row {
    let row = this.#bySession.get(sessionKey(sighting));
    for (const agent of agents) {
      const early = this.#byAgent.get(agentKey(agent));
      // Older than the session's own row, it belongs to an earlier time of this agent.
      if (early?.sessionId !== null || !sameAgent(early, { ...agent, reading: sighting.reading }) || (row !== undefined && early.seq < row.seq)) continue;
      if (row !== undefined && sameReading(row.reading, sighting.reading)) {
        this.#remove(early);
        continue;
      }
      early.sessionId = sighting.sessionId;
      this.#unsaved.add(early);
      row = early;
    }
    const current = row !== undefined && sameReading(row.reading, sighting.reading) ? this.#extend(row, sighting, nowMs) : this.#begin(sighting, nowMs);
    for (const agent of agents) this.#byAgent.set(agentKey(agent), current);
    return current;
  }

  #begin(sighting: Sighting, nowMs: number): Row {
    this.#lastSeq += 1;
    const row: Row = { ...sighting, seq: this.#lastSeq, firstSeenMs: nowMs, lastSeenMs: nowMs, savedMs: undefined };
    this.#unsaved.add(row);
    this.#index(row);
    return row;
  }

  #extend(row: Row, { agentId, agentKind, name }: Sighting, nowMs: number): Row {
    // A restarted Herdr lists an agent without its name for a while, so the last known one stays.
    const next = { agentId, agentKind: agentKind ?? row.agentKind, name: name ?? row.name };
    const changed = next.agentId !== row.agentId || next.agentKind !== row.agentKind || next.name !== row.name;
    Object.assign(row, next, { lastSeenMs: Math.max(row.lastSeenMs, nowMs) });
    if (changed || row.savedMs === undefined || row.lastSeenMs - row.savedMs >= SESSION_TICKET_LIMITS.lastSeenLagMs) this.#unsaved.add(row);
    this.#index(row);
    return row;
  }

  #index(row: Row): void {
    if (row.sessionId !== null) this.#bySession.set(sessionKey(row), row);
    this.#byAgent.set(agentKey(row), row);
  }

  #remove(row: Row): void {
    this.#unsaved.delete(row);
    this.#removed.add(row.seq);
  }

  #save(nowMs: number): void {
    const database = this.#database;
    const deleteOld = this.#deletedAtMs === undefined || nowMs - this.#deletedAtMs >= SESSION_TICKET_LIMITS.deleteEveryMs;
    if (database === undefined || (!deleteOld && this.#unsaved.size === 0 && this.#removed.size === 0)) return;
    const oldest = nowMs - SESSION_TICKET_LIMITS.keepMs;
    try {
      const busy = writeTransaction(database, () => {
        const save = database.prepare(SAVE);
        for (const row of this.#unsaved) {
          const { reading } = row;
          save.run(row.seq, row.nodeId, row.agentId, row.agentKind, row.sessionId, row.name, reading.kind, reading.kind === "ticket" ? reading.key : null, row.firstSeenMs, row.lastSeenMs);
        }
        const remove = database.prepare("DELETE FROM session_tickets WHERE seq = ?");
        for (const seq of this.#removed) remove.run(seq);
        if (deleteOld) database.prepare("DELETE FROM session_tickets WHERE last_seen_ms < ?").run(oldest);
      });
      if (busy !== undefined) throw new Error("the file is locked");
    } catch (error: unknown) {
      this.#report("written", error);
      return;
    }
    for (const row of this.#unsaved) row.savedMs = row.lastSeenMs;
    this.#unsaved.clear();
    this.#removed.clear();
    this.#reported.delete("written");
    if (!deleteOld) return;
    this.#deletedAtMs = nowMs;
    for (const rows of [this.#bySession, this.#byAgent]) for (const [key, row] of rows) if (row.lastSeenMs < oldest) rows.delete(key);
  }

  #read(where: string, value: string): SessionTicketRows {
    const rows = this.#rows(where, value);
    return rows === undefined ? { kind: "unavailable" } : { kind: "read", rows: rows.map(({ nodeId, agentKind, sessionId, name, reading, firstSeenMs, lastSeenMs }) =>
      ({ nodeId, agentKind, sessionId, name, reading, firstSeenMs, lastSeenMs })) };
  }

  #rows(where: string, value: string): Row[] | undefined {
    const database = this.#open();
    // Rows that could not be written are missing from the file, so reading it would miss them.
    if (database === undefined || this.#reported.has("written")) return undefined;
    try {
      return database.prepare(`SELECT * FROM session_tickets WHERE ${where} ORDER BY seq`).all(value).map(rowOf);
    } catch (error: unknown) {
      this.#report("read", error);
      return undefined;
    }
  }

  /** Tried again on every use until it succeeds. The version is read before anything is written, so an unknown file stays as it is. */
  #open(): DatabaseSync | undefined {
    if (this.#closed || this.#database !== undefined) return this.#database;
    let database: DatabaseSync | undefined;
    try {
      mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
      closeSync(openSync(this.#path, "a", 0o600));
      const opened = new DatabaseSync(this.#path);
      database = opened;
      const version = opened.prepare("PRAGMA user_version").get()?.user_version;
      if (version !== 0 && version !== SCHEMA_VERSION) throw new Error(`version ${String(version)} is not supported`);
      opened.exec("PRAGMA journal_mode = WAL");
      if (version === 0 && writeTransaction(opened, () => opened.exec(SCHEMA)) !== undefined) throw new Error("the file is locked");
      for (const stored of opened.prepare("SELECT * FROM session_tickets ORDER BY seq").iterate()) {
        const row = rowOf(stored);
        this.#lastSeq = row.seq;
        this.#index(row);
      }
      this.#reported.delete("opened");
      this.#database = opened;
      return opened;
    } catch (error: unknown) {
      database?.close();
      this.#report("opened", error);
      return undefined;
    }
  }

  #report(failure: "opened" | "read" | "written", error: unknown): void {
    if (this.#reported.has(failure)) return;
    this.#reported.add(failure);
    this.#onDiagnostic?.(`Session tickets at ${this.#path} could not be ${failure}`, error);
  }
}

/** One agent before and after it has a session: the same reading, and no two different kinds. */
function sameAgent(row: Row, { agentKind, reading }: Sighting): boolean {
  return sameReading(row.reading, reading) && (row.agentKind === null || agentKind === null || row.agentKind === agentKind);
}
