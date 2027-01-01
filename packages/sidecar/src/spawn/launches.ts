import type { DatabaseSync } from "node:sqlite";
import type { AgentStateMessage } from "@cairn/contract";
import type { AgentLaunchRecord } from "../feed/launch-records.ts";

export type LaunchTarget = Readonly<{ nodeId: string; generation: number; management: boolean }>;
export type LaunchKey = Readonly<{ id: string; nodeId: string; generation: number }>;
export type LaunchOccupant = Readonly<{ paneId: string; terminalId: string; cairnAgentId: string }>;
type Phase = "pending" | "uncertain" | "live" | "ended";
type LaunchRow = LaunchKey & Readonly<{
  name: string; kind: string; phase: Phase; management: number; held: number;
  paneId: string | null; terminalId: string | null; armed: number; cairnAgentId: string | null;
  record: string;
}>;

export class LaunchSlotOccupied extends Error {
  public constructor(reason = "Machine already has a launch") { super(reason); }
}

const SELECT_LAUNCH = `SELECT id, node_id AS nodeId, generation, name, kind, phase, management, held,
  pane_id AS paneId, terminal_id AS terminalId, armed, agent_identity AS cairnAgentId, launch AS record FROM launches`;

export class Launches {
  readonly #database: DatabaseSync;

  public constructor(database: DatabaseSync) {
    this.#database = database;
    database.exec(`
      CREATE TABLE IF NOT EXISTS launches (
        id TEXT PRIMARY KEY, node_id TEXT NOT NULL, generation INTEGER NOT NULL,
        name TEXT NOT NULL, kind TEXT NOT NULL, launch TEXT NOT NULL,
        management INTEGER NOT NULL, held INTEGER NOT NULL,
        pane_id TEXT, terminal_id TEXT, agent_identity TEXT, excluded_occurrence TEXT,
        armed INTEGER NOT NULL DEFAULT 0,
        phase TEXT NOT NULL CHECK (phase IN ('pending', 'uncertain', 'live', 'ended'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS launches_slots ON launches(node_id) WHERE held = 1;
      CREATE INDEX IF NOT EXISTS launches_terminal_identity ON launches(node_id, generation, terminal_id, agent_identity);
      UPDATE launches SET phase = 'ended', held = 0 WHERE phase = 'pending' AND armed = 0;
      UPDATE launches SET phase = 'uncertain' WHERE phase = 'pending';
    `);
  }

  public transaction<Result>(operation: () => Result): Result {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  public requireSlot(target: LaunchTarget, source?: LaunchOccupant): void {
    if (source !== undefined && this.#database.prepare(`SELECT 1 FROM launches WHERE node_id = ? AND phase <> 'ended'
      AND json_extract(launch, '$.waitingStart.source.cairnAgentId') = ? LIMIT 1`).get(target.nodeId, source.cairnAgentId)) {
      throw new LaunchSlotOccupied(target.management ? undefined : "Source already has a waiting start");
    }
    if (!target.management) return;
    const held = this.held(target.nodeId);
    if (held.length === 0) return;
    if (held.length === 1 && source !== undefined && held.some(launch => launch.phase === "live"
      && launch.generation === target.generation && launch.paneId === source.paneId
      && launch.terminalId === source.terminalId && launch.cairnAgentId === source.cairnAgentId)) return;
    throw new LaunchSlotOccupied();
  }

  public insert(id: string, target: LaunchTarget, record: AgentLaunchRecord, source?: LaunchOccupant): LaunchKey {
    if (!this.#database.isTransaction) throw new Error("Launch insert requires a transaction");
    this.requireSlot(target, source);
    const { nodeId, generation, management } = target;
    this.#database.prepare(`INSERT INTO launches (id, node_id, generation, name, kind, launch, management, held, phase)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`).run(id, nodeId, generation, record.agentName, record.harness,
      JSON.stringify(record), Number(management), Number(management));
    return { id, nodeId, generation };
  }

  /** A resume learns its model and effort only from the start's reply. */
  public describe(nodeId: string, paneId: string, record: AgentLaunchRecord): void {
    this.#database.prepare(`UPDATE launches SET launch = CASE
      WHEN json_type(launch, '$.waitingStart') = 'object' THEN json_set(?, '$.waitingStart', json_extract(launch, '$.waitingStart'))
      ELSE ? END WHERE node_id = ? AND pane_id = ? AND name = ? AND phase <> 'ended'`)
      .run(JSON.stringify(record), JSON.stringify(record), nodeId, paneId, record.agentName);
  }

  public forgetModel(nodeId: string, paneId: string): void {
    this.#database.prepare(`UPDATE launches SET launch = json_remove(launch, '$.model', '$.effort')
      WHERE node_id = ? AND pane_id = ? AND phase <> 'ended'`).run(nodeId, paneId);
  }

  public read(id: string): LaunchRow | undefined {
    return this.#database.prepare(`${SELECT_LAUNCH} WHERE id = ?`).get(id) as LaunchRow | undefined;
  }

  public held(nodeId: string): LaunchRow[] {
    return this.#database.prepare(`${SELECT_LAUNCH} WHERE node_id = ? AND held = 1`).all(nodeId) as LaunchRow[];
  }

  public recoverable(nodeId: string): LaunchRow[] {
    return this.#database.prepare(`${SELECT_LAUNCH} WHERE node_id = ? AND pane_id IS NOT NULL
      AND ((held = 1 AND phase IN ('live', 'ended'))
        OR (phase IN ('live', 'uncertain') AND json_type(launch, '$.waitingStart') = 'object'))`)
      .all(nodeId) as LaunchRow[];
  }

  public recordWaitingRefusal({ id, nodeId, generation }: LaunchKey, reason: string): void {
    this.#database.prepare(`UPDATE launches SET launch = json_set(launch, '$.waitingStart.refusal', ?)
      WHERE id = ? AND node_id = ? AND generation = ? AND phase <> 'ended'`).run(reason, id, nodeId, generation);
  }

  public endReplacement(target: LaunchTarget, { paneId, terminalId, cairnAgentId }: LaunchOccupant): boolean {
    return this.#database.prepare(`UPDATE launches SET phase = 'ended', held = 0 WHERE node_id = ? AND generation = ?
      AND pane_id = ? AND terminal_id = ? AND agent_identity = ? AND phase <> 'pending' AND json_type(launch, '$.waitingStart') = 'object'`)
      .run(target.nodeId, target.generation, paneId, terminalId, cairnAgentId).changes === 1;
  }

  public bind({ id, nodeId, generation }: LaunchKey, paneId: string, terminalId: string): boolean {
    return this.#database.prepare(`UPDATE launches SET pane_id = ?, terminal_id = ?
      WHERE id = ? AND node_id = ? AND generation = ? AND phase IN ('pending', 'uncertain')
        AND (pane_id IS NULL OR (pane_id = ? AND terminal_id = ?))`)
      .run(paneId, terminalId, id, nodeId, generation, paneId, terminalId).changes === 1;
  }

  public arm({ id, nodeId, generation }: LaunchKey, paneId: string, agentId?: string, priorOccurrence?: string): boolean {
    return this.#database.prepare(`UPDATE launches SET armed = 1, agent_identity = ?, excluded_occurrence = ?
      WHERE id = ? AND node_id = ? AND generation = ? AND pane_id = ? AND phase IN ('pending', 'uncertain')`)
      .run(agentId ?? null, priorOccurrence ?? null, id, nodeId, generation, paneId).changes === 1;
  }

  public keepIdentity({ id, nodeId, generation }: LaunchKey, paneId: string, agentId: string): void {
    this.#database.prepare(`UPDATE launches SET agent_identity = ?
      WHERE id = ? AND node_id = ? AND generation = ? AND pane_id = ? AND armed = 1 AND phase <> 'ended'`)
      .run(agentId, id, nodeId, generation, paneId);
  }

  public finish({ id, nodeId, generation }: LaunchKey): void {
    this.#database.prepare(`UPDATE launches SET phase = CASE WHEN armed = 1 THEN 'uncertain' ELSE 'ended' END,
      held = CASE WHEN armed = 1 THEN held ELSE 0 END WHERE id = ? AND node_id = ? AND generation = ? AND phase = 'pending'`)
      .run(id, nodeId, generation);
  }

  public live({ id, nodeId, generation }: LaunchKey, paneId: string, terminalId: string, agentIdentity: string | null): void {
    this.markLive(agentIdentity, "id = ? AND node_id = ? AND generation = ? AND pane_id = ? AND terminal_id = ?",
      id, nodeId, generation, paneId, terminalId);
  }

  public observe(nodeId: string, generation: number, agent: AgentStateMessage): void {
    if (agent.cairnAgentId == null || agent.cairnAgentIdStatus !== "bound") return;
    this.markLive(agent.cairnAgentId, `node_id = ? AND generation = ? AND pane_id = ? AND terminal_id = ?
      AND agent_identity = ? AND excluded_occurrence IS NOT ? AND phase IN ('pending', 'uncertain')`,
      nodeId, generation, agent.paneId, agent.agentId, agent.cairnAgentId, agent.occurrenceId);
  }

  private markLive(identity: string | null, match: string, ...bindings: (string | number)[]): void {
    this.#database.prepare(`UPDATE launches SET phase = 'live', agent_identity = COALESCE(?, agent_identity)
      WHERE armed = 1 AND phase <> 'ended' AND (${match}) AND (phase <> 'live' OR agent_identity IS NOT ?)`)
      .run(identity, ...bindings, identity);
  }

  public end({ id, nodeId, generation }: LaunchKey, paneId: string | null, clearSlot = true): boolean {
    return this.#database.prepare(`UPDATE launches SET phase = 'ended', held = CASE WHEN ? THEN 0 ELSE held END
      WHERE id = ? AND node_id = ? AND generation = ? AND pane_id IS ?`)
      .run(Number(clearSlot), id, nodeId, generation, paneId).changes === 1;
  }

  public reconcile(generationFor: (nodeId: string) => number | undefined): void {
    for (const launch of this.#database.prepare(`${SELECT_LAUNCH} WHERE phase <> 'ended'`).all() as LaunchRow[]) {
      if (generationFor(launch.nodeId) !== launch.generation) this.end(launch, launch.paneId, launch.armed === 0);
    }
  }

  public lookup(nodeId: string, generation: number, terminalId: string | undefined, agentIdentity: string | null | undefined): AgentLaunchRecord | undefined {
    const row = this.#database.prepare(`SELECT launch FROM launches WHERE node_id = ? AND generation = ? AND terminal_id = ? AND agent_identity = ?
      AND (phase = 'live' OR (phase = 'pending' AND armed = 1 AND excluded_occurrence IS NULL))
      ORDER BY rowid DESC LIMIT 1`).get(nodeId, generation, terminalId || null, agentIdentity || null);
    return row === undefined ? undefined : JSON.parse(String(row.launch)) as AgentLaunchRecord;
  }
}
