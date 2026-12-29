import type { DatabaseSync } from "node:sqlite";
import { SEEN_AGENTS_SCHEMA } from "@cairn/connector";
import { supportedAgentKindFor, type AgentStateMessage } from "@cairn/contract";

export type ClosedLaneCandidate = Readonly<{
  name: string; machine: string; kind: string; phase: string; order: number;
  workingDirectory?: string | undefined; endedAt?: string | undefined;
  startedAt?: string | undefined; occurrenceId?: string | undefined;
  sessionId?: string | null | undefined; model?: string | undefined; effort?: string | undefined;
  /** From the roster's record, which gives way to an attempt row of the same conversation. */
  seen?: true;
}>;

export const SEEN_KEPT_MS = 30 * 24 * 60 * 60 * 1000;
export const SEEN_KEPT_PER_MACHINE = 200;
// A Herdr restart ends every row for a moment; the limit must not delete older ends on the strength of those.
export const SEEN_SETTLED_MS = 60 * 60 * 1000;

type Listed = Readonly<{
  kind: string; sessionId: string; name: string; workingDirectory: string | null;
  model: string | null; effort: string | null; cairnAgentId: string | null;
}>;

const boundId = (agent: AgentStateMessage): string | null => agent.cairnAgentIdStatus === "bound" ? agent.cairnAgentId ?? null : null;
const keyOf = (kind: string, sessionId: string): string => JSON.stringify([kind, sessionId]);

function listed(agent: AgentStateMessage): Listed | undefined {
  const kind = agent.agentKind === undefined ? undefined : supportedAgentKindFor(agent.agentKind);
  // Without a conversation there is nothing to start again from.
  if (kind === undefined || kind === "muse" || !agent.sessionId) return undefined;
  return { kind, sessionId: agent.sessionId.toLowerCase(), name: agent.agentName ?? agent.name, workingDirectory: agent.cwd ?? null,
    model: agent.model ?? null, effort: agent.effort ?? null, cairnAgentId: boundId(agent) };
}

/** The agents each machine's completed rosters listed, and when one left them. */
export class SeenAgents {
  readonly #database: DatabaseSync;
  readonly #onError: (error: Error) => void;
  readonly #now: () => number;
  #ready = false;

  public constructor(database: DatabaseSync, onError: (error: Error) => void, now: () => number = Date.now) {
    this.#database = database;
    this.#onError = onError;
    this.#now = now;
    try {
      database.exec(SEEN_AGENTS_SCHEMA);
      this.#ready = true;
    } catch (error: unknown) {
      onError(new Error("Ended agents are not recorded: the table could not be made", { cause: error }));
    }
  }

  /** `agents` is one machine's complete roster. A failed write is reported and never reaches the feed. */
  public observe(nodeId: string, agents: readonly AgentStateMessage[]): void {
    if (!this.#ready) return;
    try {
      this.#record(nodeId, agents);
    } catch (error: unknown) {
      this.#onError(new Error(`The agents listed on ${nodeId} were not recorded`, { cause: error }));
    }
  }

  #record(nodeId: string, agents: readonly AgentStateMessage[]): void {
    const present = new Map<string, Listed>();
    for (const agent of agents) {
      const entry = listed(agent);
      if (entry !== undefined) present.set(keyOf(entry.kind, entry.sessionId), entry);
    }
    const stored = new Map(this.#database.prepare("SELECT * FROM seen_agents WHERE node_id = ?").all(nodeId)
      .map(row => [keyOf(String(row.kind), String(row.session_id)), row]));
    for (const [key, entry] of present) this.#keep(nodeId, entry, stored.get(key));
    const running = new Set(agents.map(boundId));
    const movedOn = new Set([...present.values()].map(entry => entry.cairnAgentId));
    let ended = false;
    for (const [key, row] of stored) {
      if (present.has(key) || row.ended_at !== null) continue;
      const id = typeof row.cairn_agent_id === "string" ? row.cairn_agent_id : undefined;
      // The same agent in a new conversation, as after /clear, replaces its row. An agent still listed has not ended.
      if (id !== undefined && movedOn.has(id)) this.#database.prepare("DELETE FROM seen_agents WHERE id = ?").run(row.id!);
      else if (id === undefined || !running.has(id)) {
        this.#database.prepare("UPDATE seen_agents SET ended_at = ? WHERE id = ?").run(this.#now(), row.id!);
        ended = true;
      }
    }
    if (ended) this.#prune(nodeId);
  }

  #keep(nodeId: string, entry: Listed, row: Record<string, unknown> | undefined): void {
    const values = [entry.name, entry.workingDirectory, entry.model, entry.effort, entry.cairnAgentId];
    if (row !== undefined && row.ended_at === null
      && [row.name, row.working_directory, row.model, row.effort, row.cairn_agent_id].every((value, index) => value === values[index])) return;
    this.#database.prepare("INSERT INTO seen_agents (node_id, kind, session_id, name, working_directory, model, effort, cairn_agent_id) "
      + "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (node_id, kind, session_id) DO UPDATE SET name = excluded.name, "
      + "working_directory = excluded.working_directory, model = excluded.model, effort = excluded.effort, "
      + "cairn_agent_id = excluded.cairn_agent_id, ended_at = NULL").run(nodeId, entry.kind, entry.sessionId, ...values);
  }

  #prune(nodeId: string): void {
    this.#database.prepare("DELETE FROM seen_agents WHERE ended_at < ?").run(this.#now() - SEEN_KEPT_MS);
    // Rows younger than this are neither deleted by the limit nor counted against it.
    const settled = this.#now() - SEEN_SETTLED_MS;
    this.#database.prepare("DELETE FROM seen_agents WHERE node_id = ? AND ended_at < ? AND id NOT IN "
      + "(SELECT id FROM seen_agents WHERE node_id = ? AND ended_at < ? ORDER BY ended_at DESC, id DESC LIMIT ?)")
      .run(nodeId, settled, nodeId, settled, SEEN_KEPT_PER_MACHINE);
  }

  public candidates(): readonly ClosedLaneCandidate[] {
    if (!this.#ready) return [];
    try {
      return this.#database.prepare("SELECT * FROM seen_agents WHERE ended_at IS NOT NULL ORDER BY id").all().map(row => ({
        seen: true as const, name: String(row.name), machine: String(row.node_id), kind: String(row.kind), phase: "done", order: 0,
        sessionId: String(row.session_id), endedAt: new Date(Number(row.ended_at)).toISOString(),
        ...(typeof row.working_directory === "string" ? { workingDirectory: row.working_directory } : {}),
        ...(typeof row.model === "string" ? { model: row.model } : {}),
        ...(typeof row.effort === "string" ? { effort: row.effort } : {}),
      }));
    } catch (error: unknown) {
      this.#onError(new Error("The ended agents could not be read", { cause: error }));
      return [];
    }
  }
}
