import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { SEEN_AGENTS_SCHEMA, SEEN_KEPT_MS } from "@cairn/connector";
import { supportedAgentKindFor, type AgentStateMessage } from "@cairn/contract";

export type ClosedLaneCandidate = Readonly<{
  name: string; machine: string; kind: string; phase: string; order: number;
  workingDirectory?: string | undefined; endedAt?: string | undefined;
  startedAt?: string | undefined; occurrenceId?: string | undefined;
  sessionId?: string | null | undefined; model?: string | undefined; effort?: string | undefined;
  /** From the roster's record, which gives way to an attempt row of the same conversation. */
  seen?: true;
}>;

export const SEEN_KEPT_PER_MACHINE = 200;
export const SEEN_ABSENCE_MS = 30_000;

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

type ListedTerminal = Readonly<{ terminalId: string; kind: string; message: AgentStateMessage | undefined }>;

function terminalHoldsConversation(stored: Readonly<{ kind: string; cairnAgentId: string | undefined }>, terminal: ListedTerminal | undefined): boolean {
  if (!terminal?.kind) return false;
  const agent = terminal.message;
  if (agent === undefined) return true;
  if (stored.kind === supportedAgentKindFor(terminal.kind) && !agent.sessionId) return true;
  return stored.cairnAgentId !== undefined
    && (agent.cairnAgentIdStatus === "unproven" || agent.cairnAgentIdStatus === "store-unreadable");
}

export function decideSeenDeparture(
  stored: Readonly<{ kind: string; cairnAgentId: string | undefined }>,
  terminal: ListedTerminal | undefined,
  sameAgent: AgentStateMessage | undefined,
  timing: Readonly<{ now: number; last: number | undefined; first: number | undefined }>,
): { kind: "present" | "replaced" } | { kind: "waiting" | "ended"; first: number } {
  if (sameAgent?.sessionId) return { kind: "replaced" };
  const sameKind = sameAgent !== undefined && supportedAgentKindFor(sameAgent.agentKind) === stored.kind;
  if (sameKind || terminalHoldsConversation(stored, terminal)) return { kind: "present" };
  const { now, last, first } = timing;
  if (first === undefined || last === undefined || now - last > SEEN_ABSENCE_MS) return { kind: "waiting", first: now };
  return { kind: now - first >= SEEN_ABSENCE_MS ? "ended" : "waiting", first };
}

function indexRoster(terminals: readonly ListedTerminal[]) {
  const byTerminal = new Map(terminals.map(terminal => [terminal.terminalId, terminal]));
  const byIdentity = new Map<string, AgentStateMessage>();
  const present = new Map<string, Listed & { terminalId: string }>();
  for (const { terminalId, message } of terminals) {
    if (message === undefined) continue;
    const id = boundId(message);
    if (id !== null && (message.sessionId || !byIdentity.has(id))) byIdentity.set(id, message);
    const entry = listed(message);
    if (entry !== undefined) present.set(keyOf(entry.kind, entry.sessionId), { ...entry, terminalId });
  }
  return { byTerminal, byIdentity, present };
}

/** The agents each machine's completed rosters listed, and when one left them. */
export class SeenAgents {
  readonly #database: DatabaseSync;
  readonly #onError: (error: Error) => void;
  readonly #now: () => number;
  readonly #absences = new Map<string, Map<string, number>>();
  readonly #lastList = new Map<string, number>();
  #writeFailed = false;
  #readFailed = false;
  #ready = false;

  public constructor(database: DatabaseSync, onError: (error: Error) => void, now: () => number = Date.now) {
    this.#database = database;
    this.#onError = onError;
    this.#now = now;
    this.#create();
  }

  #create(): void {
    try {
      this.#database.exec(SEEN_AGENTS_SCHEMA);
      this.#ready = true;
    } catch (error: unknown) {
      this.#reportWrite(new Error("Ended agents are not recorded: the table could not be made", { cause: error }));
    }
  }

  #reportWrite(error: Error): void {
    if (!this.#writeFailed) this.#onError(error);
    this.#writeFailed = true;
  }

  public resetAbsences(nodeId: string): void {
    this.#absences.delete(nodeId);
    this.#lastList.delete(nodeId);
  }

  public observe(nodeId: string, terminals: readonly ListedTerminal[] | undefined): void {
    if (terminals === undefined) {
      this.resetAbsences(nodeId);
      return;
    }
    if (!this.#ready) this.#create();
    if (!this.#ready) return;
    try {
      this.#record(nodeId, terminals);
      this.#writeFailed = false;
    } catch (error: unknown) {
      this.resetAbsences(nodeId);
      this.#ready = false;
      this.#reportWrite(new Error(`The agents listed on ${nodeId} were not recorded`, { cause: error }));
    }
  }

  #record(nodeId: string, terminals: readonly ListedTerminal[]): void {
    const pending = this.#absences.get(nodeId) ?? new Map<string, number>();
    const now = this.#now();
    const last = this.#lastList.get(nodeId);
    const { byTerminal, byIdentity, present } = indexRoster(terminals);
    const stored = new Map(this.#database.prepare("SELECT * FROM seen_agents WHERE node_id = ?").all(nodeId)
      .map(row => [keyOf(String(row.kind), String(row.session_id)), row]));
    for (const [key, entry] of present) this.#keep(nodeId, entry, stored.get(key));
    let ended = false;
    for (const [key, row] of stored) {
      if (present.has(key) || row.ended_at !== null) {
        pending.delete(key);
        continue;
      }
      const cairnAgentId = typeof row.cairn_agent_id === "string" ? row.cairn_agent_id : undefined;
      const result = decideSeenDeparture({ kind: String(row.kind), cairnAgentId }, byTerminal.get(String(row.terminal_id)),
        cairnAgentId === undefined ? undefined : byIdentity.get(cairnAgentId), { now, last, first: pending.get(key) });
      if (this.#applyDeparture(row, key, pending, result)) ended = true;
    }
    this.#absences.set(nodeId, pending);
    this.#lastList.set(nodeId, now);
    if (ended) this.#prune(nodeId, now);
  }

  #applyDeparture(row: Record<string, SQLOutputValue>, key: string, pending: Map<string, number>, result: ReturnType<typeof decideSeenDeparture>): boolean {
    if (result.kind === "waiting") {
      pending.set(key, result.first);
      return false;
    }
    pending.delete(key);
    if (result.kind === "replaced") this.#database.prepare("DELETE FROM seen_agents WHERE id = ?").run(row.id!);
    if (result.kind !== "ended") return false;
    this.#database.prepare("UPDATE seen_agents SET ended_at = ? WHERE id = ?").run(result.first, row.id!);
    return true;
  }

  #keep(nodeId: string, entry: Listed & { terminalId: string }, row: Record<string, unknown> | undefined): void {
    const values = [entry.terminalId, entry.name, entry.workingDirectory, entry.model, entry.effort, entry.cairnAgentId ?? (typeof row?.cairn_agent_id === "string" ? row.cairn_agent_id : null)];
    if (row !== undefined && row.ended_at === null
      && [row.terminal_id, row.name, row.working_directory, row.model, row.effort, row.cairn_agent_id].every((value, index) => value === values[index])) return;
    this.#database.prepare("INSERT INTO seen_agents (node_id, kind, session_id, terminal_id, name, working_directory, model, effort, cairn_agent_id) "
      + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (node_id, kind, session_id) DO UPDATE SET terminal_id = excluded.terminal_id, name = excluded.name, "
      + "working_directory = excluded.working_directory, model = excluded.model, effort = excluded.effort, "
      + "cairn_agent_id = excluded.cairn_agent_id, ended_at = NULL").run(nodeId, entry.kind, entry.sessionId, ...values);
  }

  #prune(nodeId: string, now: number): void {
    this.#database.prepare("DELETE FROM seen_agents WHERE ended_at < ?").run(now - SEEN_KEPT_MS);
    this.#database.prepare("DELETE FROM seen_agents WHERE node_id = ? AND ended_at IS NOT NULL AND id NOT IN "
      + "(SELECT id FROM seen_agents WHERE node_id = ? AND ended_at IS NOT NULL ORDER BY ended_at DESC, id DESC LIMIT ?)")
      .run(nodeId, nodeId, SEEN_KEPT_PER_MACHINE);
  }

  public reportRead(error: Error | undefined): void {
    if (error !== undefined && !this.#readFailed) this.#onError(error);
    this.#readFailed = error !== undefined;
  }

  public candidates(): readonly ClosedLaneCandidate[] {
    if (!this.#ready) return [];
    try {
      const rows = this.#database.prepare("SELECT * FROM seen_agents WHERE ended_at >= ? ORDER BY id").all(this.#now() - SEEN_KEPT_MS).map(row => ({
        seen: true as const, name: String(row.name), machine: String(row.node_id), kind: String(row.kind), phase: "done", order: 0,
        sessionId: String(row.session_id), endedAt: new Date(Number(row.ended_at)).toISOString(),
        ...(typeof row.working_directory === "string" ? { workingDirectory: row.working_directory } : {}),
        ...(typeof row.model === "string" ? { model: row.model } : {}),
        ...(typeof row.effort === "string" ? { effort: row.effort } : {}),
      }));
      this.reportRead(undefined);
      return rows;
    } catch (error: unknown) {
      this.reportRead(new Error("The ended agents could not be read", { cause: error }));
      return [];
    }
  }
}
