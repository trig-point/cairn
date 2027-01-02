import type { SQLOutputValue } from "node:sqlite";
import { BOARD_STOP_WORDS } from "@cairn/contract/tracked-work-page";
import { BOARD_STOPS } from "./tracked-work-board-step.ts";
import { readTicketBoardAnswer } from "./tracked-work-board-record.ts";
import { writeTransaction, type TrackedWorkDatabase } from "./tracked-work-store.ts";

const MINUTE_MS = 60_000;
export const AGENT_REST_LIMIT_MS = 15 * MINUTE_MS;
const KEEP_MS = 30 * 24 * 60 * MINUTE_MS;
const REASONS = ["startup-question", "permission-question", "api-error", "checks-running", "checks-finished", "no-reason-known"] as const;
export type RestReason = typeof REASONS[number] | keyof typeof BOARD_STOP_WORDS;
export type RestAction = "asked-at-startup" | "notified-parent" | "retried-api-error" | "closed-lane";
type RestAgent = Readonly<{ node: string; agent: string; name: string; turn: string }>;
type Row = Record<string, SQLOutputValue>;

export const AGENT_REST_TABLES = `
  CREATE TABLE agent_rests (
    id INTEGER PRIMARY KEY, node TEXT NOT NULL, agent TEXT NOT NULL, name TEXT NOT NULL, turn TEXT NOT NULL,
    start_ms INTEGER NOT NULL, due_ms INTEGER NOT NULL, eligible INTEGER NOT NULL DEFAULT 1, end_ms INTEGER, reason TEXT, actions TEXT NOT NULL DEFAULT '[]'
  ) STRICT;
  CREATE UNIQUE INDEX agent_rests_current ON agent_rests (node, agent) WHERE end_ms IS NULL;
  CREATE INDEX agent_rests_due ON agent_rests (due_ms) WHERE end_ms IS NULL AND reason IS NULL;
  CREATE INDEX agent_rests_ended ON agent_rests (end_ms);
  CREATE INDEX agent_rests_confirmed ON agent_rests (start_ms) WHERE reason IS NOT NULL;
  CREATE TABLE agent_rest_sightings (node TEXT PRIMARY KEY, seen_ms INTEGER NOT NULL) STRICT;
  CREATE TABLE agent_rest_gaps (node TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER, PRIMARY KEY (node, start_ms)) STRICT;
  CREATE INDEX agent_rest_gaps_ended ON agent_rest_gaps (end_ms);
  CREATE INDEX agent_rest_gaps_started ON agent_rest_gaps (start_ms);
  CREATE UNIQUE INDEX agent_rest_gaps_open ON agent_rest_gaps (node) WHERE end_ms IS NULL;
  CREATE INDEX board_entries_open_ticket ON board_entries (ticket_key) WHERE kind = 'ticket' AND ended_ms IS NULL;
  CREATE INDEX observations_rest_pull ON observations (lower(external_id), confirmed_sequence) WHERE role = 'pr-status' AND confirmed_outcome = 'read';
`;

function reasonOf(value: SQLOutputValue | undefined): RestReason {
  if (typeof value === "string" && (REASONS.some(reason => reason === value) || Object.hasOwn(BOARD_STOP_WORDS, value))) return value as RestReason;
  throw new Error("Invalid saved agent rest reason");
}

export class AgentRestRecord {
  private readonly database: TrackedWorkDatabase;

  constructor(database: TrackedWorkDatabase) { this.database = database; }

  current(node: string, agent: string) {
    return this.database.prepare("SELECT id, turn, due_ms, reason, eligible FROM agent_rests WHERE node = ? AND agent = ? AND end_ms IS NULL").get(node, agent);
  }

  begin({ node, agent, name, turn }: RestAgent, at: number, limit = AGENT_REST_LIMIT_MS, eligible = true): number {
    return Number(this.database.prepare("INSERT INTO agent_rests (node, agent, name, turn, start_ms, due_ms, eligible) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(node, agent, name, turn, at, at + limit, Number(eligible)).lastInsertRowid);
  }

  end(id: number, at: number): void {
    this.database.prepare("DELETE FROM agent_rests WHERE id = ? AND reason IS NULL").run(id);
    this.database.prepare("UPDATE agent_rests SET end_ms = max(start_ms, ?) WHERE id = ? AND end_ms IS NULL").run(at, id);
  }

  due(at: number, node?: string) {
    const filter = node === undefined ? "" : " AND node = ?";
    return this.database.prepare(`SELECT id, node, agent, eligible FROM agent_rests WHERE end_ms IS NULL AND reason IS NULL AND due_ms < ?${filter} ORDER BY due_ms`)
      .all(at, ...node === undefined ? [] : [node]);
  }

  qualify(id: number, reason: RestReason): void {
    this.database.prepare("UPDATE agent_rests SET reason = ? WHERE id = ? AND end_ms IS NULL AND reason IS NULL").run(reason, id);
  }

  reassess(id: number, at: number, limit: number, eligible: boolean): void {
    this.database.prepare("UPDATE agent_rests SET start_ms = ?, due_ms = ?, eligible = ? WHERE id = ? AND reason IS NULL").run(at, at + limit, Number(eligible), id);
  }

  boardReason(ticket: string): RestReason | undefined {
    const answer = readTicketBoardAnswer(this.database, ticket);
    if (answer?.kind !== "stop" || !Object.hasOwn(BOARD_STOPS, answer.type)) return;
    const reason = answer.type as keyof typeof BOARD_STOPS;
    return BOARD_STOPS[reason].unread ? undefined : reason;
  }

  checksSettled(address: string, head: string): boolean {
    return this.database.prepare("SELECT finished FROM pr_check_episodes WHERE address = ? AND head = ?").get(address, head)?.finished === 1;
  }

  promote(at: number, decide: (node: string, agent: string, id: number, eligible: boolean) => void, onlyNode?: string): void {
    this.write(() => {
      for (const entry of this.due(at, onlyNode)) decide(String(entry.node), String(entry.agent), Number(entry.id), entry.eligible === 1);
    });
  }

  restart(): void {
    this.database.exec("INSERT OR IGNORE INTO agent_rest_gaps SELECT node, seen_ms, NULL FROM agent_rest_sightings");
  }

  pauseDeadline(id: number, duration: number): void {
    this.database.prepare("UPDATE agent_rests SET due_ms = due_ms + ? WHERE id = ? AND reason IS NULL").run(duration, id);
  }

  action(id: number, action: RestAction): void {
    this.database.prepare(`UPDATE agent_rests SET actions = json_insert(actions, '$[#]', ?) WHERE id = ?
      AND NOT EXISTS (SELECT 1 FROM json_each(actions) WHERE value = ?)`).run(action, id, action);
  }

  sight(node: string, at: number, firstList: boolean, present: ReadonlyMap<string, string | null>) {
    const carried = new Map<string, number>();
    this.write(() => {
      const prior = this.database.prepare("SELECT seen_ms FROM agent_rest_sightings WHERE node = ?").get(node);
      if (firstList && prior !== undefined) {
        const seen = Number(prior.seen_ms);
        if (at > seen) this.database.prepare("INSERT OR REPLACE INTO agent_rest_gaps VALUES (?, ?, ?)").run(node, seen, at);
        else this.database.prepare("DELETE FROM agent_rest_gaps WHERE node = ? AND end_ms IS NULL").run(node);
        for (const row of this.currentOn(node)) {
          const turn = present.get(String(row.agent));
          if (turn !== null && turn !== row.turn) this.end(Number(row.id), seen);
          else {
            carried.set(String(row.agent), Number(row.id));
            this.pauseDeadline(Number(row.id), Math.max(0, at - seen));
          }
        }
      }
      this.database.prepare("INSERT OR REPLACE INTO agent_rest_sightings VALUES (?, ?)").run(node, at);
    });
    return carried;
  }

  lost(node: string, at: number): void {
    this.write(() => {
      this.database.prepare("INSERT OR IGNORE INTO agent_rest_gaps VALUES (?, ?, NULL)").run(node, at);
      this.database.prepare("INSERT OR REPLACE INTO agent_rest_sightings VALUES (?, ?)").run(node, at);
    });
  }

  private currentOn(node: string): Row[] {
    return this.database.prepare("SELECT id, agent, turn FROM agent_rests WHERE node = ? AND end_ms IS NULL").all(node);
  }

  private write(operation: () => void): void {
    if (writeTransaction(this.database, operation) !== undefined) throw new Error("Agent rest record is busy");
  }

  prune(at: number): void {
    this.database.prepare("DELETE FROM agent_rests WHERE end_ms <= ?").run(at - KEEP_MS);
    this.database.prepare(`DELETE FROM agent_rests WHERE end_ms IS NULL AND node IN
      (SELECT node FROM agent_rest_gaps WHERE end_ms IS NULL AND start_ms <= ?)`).run(at - KEEP_MS);
    this.database.prepare("DELETE FROM agent_rest_gaps WHERE end_ms <= ?").run(at - KEEP_MS);
  }

  read(from: number, to: number, state: "open" | "ended" | "all" = "all") {
    const rests = this.database.prepare(`WITH visible AS (
      SELECT rest.*, coalesce(rest.end_ms, gap.start_ms) AS visible_end FROM agent_rests AS rest
      LEFT JOIN agent_rest_gaps AS gap ON gap.node = rest.node AND gap.end_ms IS NULL
      WHERE rest.reason IS NOT NULL AND rest.start_ms < ?
    ) SELECT * FROM visible WHERE (visible_end IS NULL OR visible_end > ?)
      AND (? = 'all' OR (visible_end IS NULL) = (? = 'open')) ORDER BY start_ms`).all(to, from, state, state)
      .map(row => ({ id: Number(row.id), node: String(row.node), agent: String(row.agent), name: String(row.name),
        start: Number(row.start_ms), end: row.visible_end === null ? null : Number(row.visible_end), reason: reasonOf(row.reason), actions: JSON.parse(String(row.actions)) as RestAction[] }));
    const counts = Object.fromEntries([...Map.groupBy(rests, rest => rest.reason)].map(([reason, rows]) => [reason, rows.length]));
    const unseen = this.database.prepare("SELECT * FROM agent_rest_gaps WHERE start_ms < ? AND (end_ms IS NULL OR end_ms > ?) ORDER BY start_ms").all(to, from)
      .map(row => ({ node: String(row.node), start: Math.max(from, Number(row.start_ms)), end: Math.min(to, row.end_ms === null ? to : Number(row.end_ms)) }));
    return { rests, counts, unseen };
  }
}
