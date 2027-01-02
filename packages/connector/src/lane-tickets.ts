import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";
import { readGeminiConversationRoute, readGeminiFolderDecides, readGeminiGatewayLane, readLaneTickets, startAttemptsPath, type GeminiListedLane } from "./actions/start-attempts.ts";

export type ReadLaneTickets = (cairnAgentIds: readonly string[]) => ReadonlyMap<string, string>;

/**
 * Stamps each lane bound to a Cairn agent ID with the ticket its start store reads for that ID.
 * Any other lane, and every lane when the read fails, goes unstamped, which reads as Ticket unknown.
 */
export function stampLaneTickets(event: RawFeedEvent, read: ReadLaneTickets,
  onDiagnostic: (message: string, error?: unknown) => void): RawFeedEvent {
  if (event.event !== "agent.list") return event;
  const boundId = (agent: RawAgentSnapshot) => agent.cairn_agent_id_status === "bound" && typeof agent.cairn_agent_id === "string"
    ? agent.cairn_agent_id : undefined;
  let tickets: ReadonlyMap<string, string> = new Map();
  try { tickets = read(event.agents.flatMap(agent => boundId(agent) ?? [])); }
  catch (error: unknown) { onDiagnostic("Lane tickets unreadable; lanes read Ticket unknown", error); }
  const agents = event.agents.map((agent): RawAgentSnapshot => {
    const { lane_ticket: incoming, ...unstamped } = agent;
    void incoming;
    const id = boundId(agent);
    const ticket = id === undefined ? undefined : tickets.get(id);
    return ticket === undefined ? unstamped : { ...unstamped, lane_ticket: ticket };
  });
  return { ...event, agents };
}

/** A read-only view of a connector's start store from another process on the same machine. */
export class LaneTicketReader {
  readonly #path: string;
  #database: DatabaseSync | undefined;

  public constructor(stateRoot: string, nodeId: string) { this.#path = startAttemptsPath(stateRoot, nodeId); }

  public read(cairnAgentIds: readonly string[]): ReadonlyMap<string, string> {
    const database = cairnAgentIds.length === 0 ? this.#database : this.#open();
    return database === undefined ? new Map() : readLaneTickets(database, cairnAgentIds);
  }

  public hasStartRecords(): boolean {
    return this.#open() !== undefined;
  }

  public runsOnGeminiGateway(lane: GeminiListedLane): boolean {
    const database = this.#open();
    return database !== undefined && readGeminiGatewayLane(database, lane);
  }

  public geminiConversationRoute(sessionId: string, paneId: string, folder?: string): "gateway" | "own-login" | "unrecorded" {
    const database = this.#open();
    return database === undefined ? "unrecorded" : readGeminiConversationRoute(database, sessionId, paneId, folder);
  }

  public geminiFolderDecides(sessionId: string): boolean {
    const database = this.#open();
    return database !== undefined && readGeminiFolderDecides(database, sessionId);
  }

  #open(): DatabaseSync | undefined {
    if (this.#database !== undefined || !existsSync(this.#path)) return this.#database;
    const sqlite = process.getBuiltinModule("node:sqlite");
    if (sqlite === undefined) throw new Error("SQLite is unavailable");
    const database = new sqlite.DatabaseSync(this.#path, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 100");
    this.#database = database;
    return database;
  }

  public close(): void {
    this.#database?.close();
    this.#database = undefined;
  }
}
