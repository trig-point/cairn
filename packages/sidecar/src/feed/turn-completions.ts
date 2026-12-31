import type { AgentStateMessage, TurnCompletionIdentity } from "@cairn/contract";
import type { ClaudeSessionStatusReading, DaemonAgentStatus } from "@cairn/contract/fleet";
import type { CheckpointAgent, StoredMachine, TurnCheckpointStore, TurnMode } from "./turn-checkpoint.ts";
import type { ScreenReadOutcome } from "./input-inference.ts";

/** The lane fields a notice needs; the inferred `state` is left out so nothing can detect a turn from it. */
type ListedBinding = Pick<AgentStateMessage, "cairnAgentId" | "cairnAgentIdStatus">;
export type ListedLane = ListedBinding & Pick<AgentStateMessage, "occurrenceId" | "sessionId" | "name" | "agentName" | "role" | "parentRef">;

/** One agent row of an authoritative list, after the list was applied to the roster. */
export type ListedTurn = Readonly<ListedBinding & {
  lane: ListedLane;
  terminalId: string;
  status: DaemonAgentStatus;
  /** Claude's own session status as the incoming list stamped it; absent for other agents or with no reader. */
  sessionStatus: ClaudeSessionStatusReading | undefined;
  geminiScreen?: ScreenReadOutcome["kind"] | undefined;
  /** True when this list shows a turn that finished since the last one recorded for the agent. */
  completed: boolean;
  /** True when that finish was matched against the checkpoint saved before a sidecar restart. */
  recovered: boolean;
  /** Last known completion for this row, including a baseline. Only `completed` marks a new finish. */
  completionIdentity: TurnCompletionIdentity | undefined;
}>;

/**
 * `listed` holds every raw row's agent key. `complete` is the feed's `absenceProvenFor` answer for this list: false for a
 * control-leg replacement's partial successor list. It only gates forgetting rows the list omits.
 */
export type AuthoritativeList = Readonly<{ nodeId: string; receivedAt: string; turns: readonly ListedTurn[]; listed: ReadonlySet<string>; complete: boolean; openSwitches?: ReadonlySet<string>; away?: ReadonlySet<string> }>;
export type AuthoritativeListListener = (list: AuthoritativeList) => void;

/** A launch is followed across a feed reconnect by its session; only a sessionless one falls back to its occurrence. */
export function agentKey({ sessionId, occurrenceId }: Readonly<{ sessionId: string | null | undefined; occurrenceId: string }>): string {
  return JSON.stringify(sessionId == null ? ["occurrence", occurrenceId] : ["session", sessionId]);
}

/** One session in one terminal: two terminals on a session keep separate turn records. */
export const turnKey = (agent: Parameters<typeof agentKey>[0], terminalId: string): string => JSON.stringify([agentKey(agent), terminalId]);

/**
 * `hasSession` is false until the agent reports a session; Codex works briefly at startup without one, which is not a turn.
 * `delivered` is false when the row has no roster message, so no notice can carry its turn.
 */
export type TurnRow = Readonly<{
  key: string; sessionKey: string; status: DaemonAgentStatus; completionSeq: number | undefined; stateSeq: number | undefined; hasSession: boolean; delivered?: boolean;
}>;
/** `highestSeq` is the largest counter on any raw row of the list, including rows without a roster record. */
export type ListContext = Readonly<{ highestSeq?: number | undefined; subscribed?: boolean }>;
export type ListedCompletions = Readonly<{ completed: ReadonlySet<string>; recovered: ReadonlySet<string>;
  identities: ReadonlyMap<string, TurnCompletionIdentity> }>;

type AgentTurns = {
  completionSeq: number | undefined; stateSeq: number | undefined; status: DaemonAgentStatus; sawWorking: boolean; ranTurn: boolean;
  hasSession: boolean;
  completionIdentity: TurnCompletionIdentity | undefined;
  savedIdentity?: TurnCompletionIdentity | undefined;
  awaitingCompletion?: boolean;
  /** Loaded from the checkpoint and not yet compared with a delivered list. */
  restored: boolean;
};
type Persisted = Omit<CheckpointAgent, "key">;
type Loaded = { mode: TurnMode; highWater: number | undefined; lastSeenMs: number };
type MachineTurns = {
  feedGeneration: number | undefined;
  completionGeneration: number;
  generationWritten: number | undefined;
  sequenceMode: boolean;
  mode: TurnMode;
  highWater: number | undefined;
  lastSeenMs: number | undefined;
  agents: Map<string, AgentTurns>;
  /** The checkpoint as loaded at startup, kept while any restored row remains. */
  loaded: Loaded | undefined;
  dirty: Set<string>;
  deleted: Set<string>;
  machineDirty: boolean;
  rewrite: boolean;
  lastSeenWrittenMs: number | undefined;
  highWaterWritten: number | undefined;
};

/** A checkpoint older than this, measured from the machine's last list, is not trusted to describe the current Herdr run. */
export const TURN_CHECKPOINT_MAX_AGE_MS = 24 * 60 * 60_000;
/** The longest a machine's last-seen timestamp can go unwritten while nothing else in its checkpoint changes. */
const LAST_SEEN_WRITE_MS = 5 * 60_000;

const working = (status: DaemonAgentStatus): boolean => status === "working" || status === "blocked";
// Herdr 0.9.1 has no completion field, and a focused pane ends its turn on `idle`, never `done` (CAI-5768).
const FALLBACK_FINISHES: ReadonlySet<DaemonAgentStatus> = new Set(["done", "idle"]);
const maxSeq = (left: number | undefined, right: number | undefined): number | undefined =>
  left === undefined ? right : right === undefined ? left : Math.max(left, right);
const persisted = ({ completionSeq, stateSeq, sawWorking, completionIdentity }: AgentTurns): Persisted =>
  ({ completionSeq, stateSeq, sawWorking, completionIdentity });
const samePersisted = (left: Persisted, right: Persisted): boolean =>
  left.completionSeq === right.completionSeq && left.stateSeq === right.stateSeq && left.sawWorking === right.sawWorking
  && left.completionIdentity === right.completionIdentity;
const expired = (lastSeenMs: number, now: number): boolean => lastSeenMs > now || now - lastSeenMs > TURN_CHECKPOINT_MAX_AGE_MS;

/**
 * Finds finished turns in Herdr's raw list rows, keyed by the caller per agent session and terminal. A machine
 * whose list carries `completion_seq` on any row reads that field until its feed generation changes;
 * otherwise a working or blocked agent that turns done, or a working one that turns idle, with a higher
 * `state_change_seq` finished.
 *
 * With a checkpoint store, rows with a session on a machine in sequence mode are saved on each list, keyed by
 * session and terminal, and restored at construction. Transition-only rows retain their identities across
 * restarts and establish a fresh detection baseline. A restored sequence row is compared only while a list listener
 * is subscribed and only by a list that delivers its turn: a `completion_seq` above both its stored value and
 * the machine's stored high-water is one finish. A restored row going down, or changing without passing that
 * high-water, means Herdr restarted, and every restored row on the machine is re-baselined without a finish.
 *
 * A machine's last-seen time advances only on its agent lists, so a feed that sends no list for a day expires its
 * checkpoint at the next restart.
 */
export class TurnCompletions {
  private readonly machines = new Map<string, MachineTurns>();
  private readonly store: TurnCheckpointStore | undefined;
  private frozen = false;

  public constructor(store?: TurnCheckpointStore) {
    this.store = store;
    if (store === undefined) return;
    const now = store.nowMs();
    for (const stored of store.load()) {
      const machine = restoredMachine(stored);
      if (expired(stored.lastSeenMs, now)) {
        this.expireStale(machine);
        this.commit(stored.nodeId, machine);
      }
      this.machines.set(stored.nodeId, machine);
    }
  }

  /** From here on, nothing restored is compared or written, so a list after the notices close consumes no checkpoint. */
  public freeze(): void {
    this.frozen = true;
  }

  /** A status event never completes a turn; a working or blocked one only records that the agent worked. */
  public statusChanged(nodeId: string, key: string, status: DaemonAgentStatus, hasSession: boolean): void {
    const machine = this.machines.get(nodeId);
    const agent = machine?.agents.get(key);
    if (machine === undefined || agent === undefined) return;
    const before = persisted(agent);
    if (working(status)) agent.sawWorking = true;
    if (hasSession && status === "working") agent.ranTurn = true;
    if (!samePersisted(before, persisted(agent))) machine.dirty.add(key);
  }

  /** Returns the keys whose turn finished. Only a complete list forgets unlisted agents; changes are committed before this returns. */
  public list(nodeId: string, generation: number | undefined, rows: readonly TurnRow[], complete: boolean, context: ListContext = {}): ListedCompletions {
    const live = (context.subscribed ?? true) && !this.frozen;
    const machine = this.machineAt(nodeId, generation);
    const listed = new Set(rows.map(row => row.key));
    takeOver(machine, rows, listed, complete);
    const sequenceEvidence = rows.some(row => row.completionSeq !== undefined);
    // Age is checked on every list that compares restored rows, so neither an earlier list with no completion_seq nor
    // a sibling compared earlier can vouch for a row that waited past the limit.
    if (live && sequenceEvidence) this.expireStale(machine);
    if (sequenceEvidence) machine.sequenceMode = true;
    this.updateMode(nodeId, machine, rows, sequenceEvidence);
    const listMax = rows.reduce<number | undefined>((max, row) => maxSeq(max, maxSeq(row.stateSeq, row.completionSeq)), context.highestSeq);
    this.checkResets(machine, rows, listMax, live);
    // Restored sequence rows wait for sequence evidence and a listener that can receive their finish.
    const compareRestored = live && sequenceEvidence;
    // Herdr may list nothing just after it starts, so an empty list leaves restored rows for a later list or their age limit.
    if (complete) prune(machine, listed, live && rows.length > 0);
    const completions = this.applyRows(machine, rows, compareRestored);
    machine.highWater = maxSeq(machine.highWater, listMax);
    if (machine.loaded !== undefined && ![...machine.agents.values()].some(agent => agent.restored)) machine.loaded = undefined;
    if (this.store !== undefined) {
      machine.lastSeenMs = this.store.nowMs();
      if (live) this.commit(nodeId, machine);
    }
    return { ...completions, identities: this.listedIdentities(machine, rows) };
  }

  private listedIdentities(machine: MachineTurns, rows: readonly TurnRow[]): ReadonlyMap<string, TurnCompletionIdentity> {
    const identities = new Map<string, TurnCompletionIdentity>();
    for (const { key } of rows) {
      const agent = machine.agents.get(key);
      const identity = agent?.completionIdentity;
      if (identity !== undefined && (this.store === undefined || identity === agent?.savedIdentity)) {
        identities.set(key, identity);
      }
    }
    return identities;
  }

  private applyRows(machine: MachineTurns, rows: readonly TurnRow[], compareRestored: boolean): Omit<ListedCompletions, "identities"> {
    const completed = new Set<string>();
    const recovered = new Set<string>();
    for (const row of rows) {
      const finish = this.applyRow(machine, row, compareRestored);
      if (finish !== undefined) completed.add(row.key);
      if (finish === "recovered") recovered.add(row.key);
    }
    return { completed, recovered };
  }

  private machineAt(nodeId: string, generation: number | undefined): MachineTurns {
    let machine = this.machines.get(nodeId);
    if (machine === undefined) this.machines.set(nodeId, machine = newMachine(generation));
    if (machine.feedGeneration === generation) return machine;
    // A restored machine's first list adopts its generation and keeps the stored high-water.
    const reconnect = machine.feedGeneration !== undefined;
    machine.feedGeneration = generation;
    machine.sequenceMode = false;
    if (!reconnect) return machine;
    // A reconnect may follow a daemon restart where state_change_seq restarts from a low value. Restored rows keep
    // theirs, because the restart check compares against them.
    for (const agent of machine.agents.values()) {
      if (agent.restored) continue;
      agent.stateSeq = undefined;
      agent.awaitingCompletion = true;
    }
    machine.highWater = undefined;
    return machine;
  }

  private applyRow(machine: MachineTurns, row: TurnRow, compareRestored: boolean): "live" | "recovered" | undefined {
    const agent = machine.agents.get(row.key);
    if (agent === undefined) {
      const completionIdentity = row.completionSeq === undefined ? undefined : {
        generation: machine.completionGeneration, sequence: row.completionSeq,
      };
      machine.agents.set(row.key, liveAgent(row, completionIdentity));
      machine.dirty.add(row.key);
      return undefined;
    }
    const before = persisted(agent);
    const gainedSession = row.hasSession && !agent.hasSession;
    agent.hasSession = row.hasSession;
    let finish: "live" | "recovered" | undefined;
    if (agent.restored) {
      if (machine.loaded?.mode === "sequence") {
        if (!compareRestored || row.delivered === false) return undefined;
        agent.restored = false;
        if (restoredFinished(agent, row, machine.loaded.highWater)) finish = "recovered";
      } else Object.assign(agent, liveAgent(row, agent.completionIdentity));
    } else if (machine.sequenceMode ? sequenceFinished(agent, row) : fallbackFinished(agent, row)) {
      finish = "live";
    }
    if (finish !== undefined) recordCompletion(machine, agent, machine.sequenceMode ? row.completionSeq : row.stateSeq);
    if (gainedSession || !samePersisted(before, persisted(agent))) machine.dirty.add(row.key);
    return finish;
  }

  /** Every machine with turn state, restored or live. */
  public nodeIds(): readonly string[] {
    return [...this.machines.keys()];
  }

  public forget(nodeId: string): void {
    this.machines.delete(nodeId);
    this.store?.forgetMachine(nodeId);
  }

  /** Only the upgrade direction is checked: a missing field never proves an older Herdr. */
  private updateMode(nodeId: string, machine: MachineTurns, rows: readonly TurnRow[], sequenceEvidence: boolean): void {
    if (sequenceEvidence && machine.mode !== "sequence") {
      if (machine.loaded !== undefined) {
        this.store?.logOnce(`upgrade:${nodeId}`, `Lane turn checkpoint for ${nodeId} was saved before its Herdr reported completion_seq; starting it again`);
      }
      machine.highWater = undefined;
      machine.mode = "sequence";
      machine.machineDirty = true;
      machine.rewrite = true;
    } else if (machine.mode === "unknown" && rows.some(row => row.status === "done" || row.status === "idle")) {
      machine.mode = "transition";
      machine.machineDirty = true;
    }
  }

  /** Rows still restored past the age limit are dropped as if they had expired at load; rows already compared stay. */
  private expireStale(machine: MachineTurns): void {
    const { loaded } = machine;
    if (loaded === undefined || (this.store !== undefined && !expired(loaded.lastSeenMs, this.store.nowMs()))) return;
    const compared = [...machine.agents.values()].some(agent => !agent.restored);
    this.dropRestored(machine, compared ? machine.highWater : undefined);
    if (compared) return;
    machine.mode = "unknown";
    machine.rewrite = true;
  }

  private checkResets(machine: MachineTurns, rows: readonly TurnRow[], listMax: number | undefined, live: boolean): void {
    if (live) this.checkRestored(machine, rows, listMax);
    const reset = rows.some(row => {
      const agent = machine.agents.get(row.key);
      return agent?.restored === false && counterDecreased(agent, row) && resetEvidence(agent, row);
    });
    if (!reset) return;
    advanceCompletionGeneration(machine);
    machine.highWater = undefined;
  }

  /** The whole-list restart scan, run before deciding any restored row. */
  private checkRestored(machine: MachineTurns, rows: readonly TurnRow[], listMax: number | undefined): void {
    const { loaded } = machine;
    if (loaded?.mode !== "sequence") return;
    const highWater = loaded.highWater;
    const moved = (value: number | undefined, stored: number | undefined): boolean => value !== undefined && value !== stored
      && ((stored !== undefined && value < stored) || (highWater !== undefined && value <= highWater));
    const restarted = rows.some((row) => {
      const agent = machine.agents.get(row.key);
      return agent?.restored === true && (moved(row.stateSeq, agent.stateSeq) || moved(row.completionSeq, agent.completionSeq));
    });
    if (!restarted) return;
    const byKey = new Map(rows.map(row => [row.key, row]));
    for (const [key, agent] of machine.agents) {
      const row = agent.restored ? byKey.get(key) : undefined;
      if (!agent.restored || row === undefined) continue;
      Object.assign(agent, { completionSeq: row.completionSeq, stateSeq: row.stateSeq, status: row.status, sawWorking: working(row.status),
        ranTurn: row.hasSession && row.status === "working", restored: false });
      machine.dirty.add(key);
    }
    this.dropRestored(machine, listMax);
  }

  private dropRestored(machine: MachineTurns, highWater: number | undefined): void {
    for (const [key, agent] of machine.agents) {
      if (!agent.restored) continue;
      machine.agents.delete(key);
      machine.deleted.add(key);
    }
    machine.loaded = undefined;
    machine.highWater = highWater;
    machine.machineDirty = true;
  }

  private commit(nodeId: string, machine: MachineTurns): void {
    const store = this.store;
    if (store === undefined) return;
    const now = store.nowMs();
    const kept = (agent: AgentTurns | undefined): agent is AgentTurns => agent !== undefined && agent.hasSession
      && (!agent.restored || machine.loaded?.mode === machine.mode)
      && (machine.mode === "sequence" || agent.completionIdentity !== undefined);
    const upserts: CheckpointAgent[] = [];
    for (const key of machine.rewrite ? machine.agents.keys() : machine.dirty.values()) {
      const agent = machine.agents.get(key);
      if (kept(agent)) upserts.push({ key, ...persisted(agent) });
    }
    const deletes = machine.rewrite ? [] : [...machine.deleted];
    // While restored rows wait, the stored high-water and last-seen time stay at their loaded values, so a later restart
    // still compares the rows against that high-water and they cannot renew their own age limit.
    const loaded = machine.loaded?.mode === machine.mode ? machine.loaded : undefined;
    const highWater = loaded === undefined ? machine.highWater : loaded.highWater;
    const lastSeenMs = loaded?.lastSeenMs ?? machine.lastSeenMs ?? now;
    const lastSeenDue = loaded === undefined && (machine.lastSeenWrittenMs === undefined || now - machine.lastSeenWrittenMs >= LAST_SEEN_WRITE_MS);
    if (!machine.machineDirty && !machine.rewrite && !lastSeenDue && highWater === machine.highWaterWritten && upserts.length === 0 && deletes.length === 0) {
      machine.dirty.clear();
      return;
    }
    const outcome = store.write([{ nodeId, machine: { mode: machine.mode, highWater, lastSeenMs, generation: machine.completionGeneration },
      upserts, deletes, replace: machine.rewrite }]);
    if (outcome !== "written") {
      machine.rewrite = true;
      if (outcome === "failed" && machine.generationWritten !== machine.completionGeneration
        && store.reserveGeneration(nodeId, machine.completionGeneration)) machine.generationWritten = machine.completionGeneration;
      return;
    }
    machine.generationWritten = machine.completionGeneration;
    for (const { key, completionIdentity } of upserts) machine.agents.get(key)!.savedIdentity = completionIdentity;
    machine.highWaterWritten = highWater;
    machine.dirty.clear();
    machine.deleted.clear();
    machine.machineDirty = false;
    machine.rewrite = false;
    machine.lastSeenWrittenMs = lastSeenMs;
  }
}

/** A new row takes one restored row of its session. A partial list proves no terminal gone, so it moves only a session-keyed one. */
function takeOver(machine: MachineTurns, rows: readonly TurnRow[], listed: ReadonlySet<string>, complete: boolean): void {
  for (const { key, sessionKey } of rows) {
    if (machine.agents.has(key)) continue;
    const otherTerminal = `${JSON.stringify([sessionKey]).slice(0, -1)},`;
    const [savedKey, agent] = [...machine.agents].find(([candidate, { restored }]) => restored
      && (candidate === sessionKey || (complete && !listed.has(candidate) && candidate.startsWith(otherTerminal)))) ?? [];
    if (savedKey === undefined || agent === undefined) continue;
    machine.agents.set(key, agent).delete(savedKey);
    machine.deleted.add(savedKey);
    machine.dirty.add(key);
  }
}

/** Deletes agents a complete list omits; restored rows are deleted only when `pruneRestored` is true. */
function prune(machine: MachineTurns, listed: ReadonlySet<string>, pruneRestored: boolean): void {
  for (const [key, agent] of machine.agents) {
    if (listed.has(key) || (agent.restored && !pruneRestored)) continue;
    machine.agents.delete(key);
    machine.deleted.add(key);
    if (agent.completionIdentity?.generation === machine.completionGeneration) advanceCompletionGeneration(machine);
  }
}

function newMachine(generation: number | undefined): MachineTurns {
  return { feedGeneration: generation, completionGeneration: 0, generationWritten: undefined, sequenceMode: false, mode: "unknown", highWater: undefined, lastSeenMs: undefined, agents: new Map(), loaded: undefined,
    dirty: new Set(), deleted: new Set(), machineDirty: true, rewrite: false, lastSeenWrittenMs: undefined, highWaterWritten: undefined };
}

function restoredMachine(stored: StoredMachine): MachineTurns {
  const machine: MachineTurns = { ...newMachine(undefined), mode: stored.mode, highWater: stored.highWater, lastSeenMs: stored.lastSeenMs,
    completionGeneration: stored.generation + 1, generationWritten: stored.generation,
    lastSeenWrittenMs: stored.lastSeenMs, highWaterWritten: stored.highWater,
    loaded: { mode: stored.mode, highWater: stored.highWater, lastSeenMs: stored.lastSeenMs } };
  for (const agent of stored.agents) {
    machine.agents.set(agent.key, { completionSeq: agent.completionSeq, stateSeq: agent.stateSeq, status: "unknown", sawWorking: agent.sawWorking,
      completionIdentity: agent.completionIdentity, savedIdentity: agent.completionIdentity, ranTurn: false, hasSession: true, restored: true });
  }
  return machine;
}

function liveAgent(row: TurnRow, completionIdentity: TurnCompletionIdentity | undefined): AgentTurns {
  return { completionSeq: row.completionSeq, stateSeq: row.stateSeq, status: row.status, sawWorking: working(row.status),
    ranTurn: row.hasSession && row.status === "working", hasSession: row.hasSession, restored: false, completionIdentity };
}

function advanceCompletionGeneration(machine: MachineTurns): void {
  machine.completionGeneration += 1;
  machine.machineDirty = true;
}

function recordCompletion(machine: MachineTurns, agent: AgentTurns, sequence: number | undefined): void {
  if (sequence === undefined) return;
  const previous = agent.completionIdentity;
  if (previous?.generation === machine.completionGeneration && sequence <= previous.sequence) advanceCompletionGeneration(machine);
  agent.completionIdentity = { generation: machine.completionGeneration, sequence };
}

/** A restored row finishes only on a value above both its stored value and the loaded high-water; a missing value keeps the stored value. */
function restoredFinished(agent: AgentTurns, row: TurnRow, highWater: number | undefined): boolean {
  agent.status = row.status;
  if (row.stateSeq !== undefined) agent.stateSeq = row.stateSeq;
  const value = row.completionSeq;
  if (value === undefined) {
    if (working(row.status)) agent.sawWorking = true;
    return false;
  }
  const last = agent.completionSeq;
  const finished = (last === undefined || value > last) && (highWater === undefined || value > highWater);
  agent.completionSeq = value;
  if (value !== last) { agent.sawWorking = false; agent.ranTurn = false; }
  return finished;
}

/** A lower counter needs reconnect or work evidence before it replaces the baseline. */
function sequenceFinished(agent: AgentTurns, row: TurnRow): boolean {
  if (counterDecreased(agent, row) && !resetEvidence(agent, row)) return false;
  const shortTurn = agent.awaitingCompletion === true && row.completionSeq !== 0
    && agent.stateSeq !== undefined && row.stateSeq !== undefined && row.stateSeq > agent.stateSeq;
  agent.status = row.status;
  agent.stateSeq = row.stateSeq;
  const value = row.completionSeq;
  if (value === undefined) {
    if (working(row.status)) agent.sawWorking = true;
    return false;
  }
  const last = agent.completionSeq;
  const finished = last === undefined ? agent.sawWorking : value > last || (value < last && (agent.sawWorking || shortTurn));
  agent.awaitingCompletion = false;
  agent.completionSeq = value;
  if (value !== last) { agent.sawWorking = false; agent.ranTurn = false; }
  return finished;
}

function counterDecreased(agent: AgentTurns, row: TurnRow): boolean {
  return agent.completionSeq !== undefined && row.completionSeq !== undefined && row.completionSeq < agent.completionSeq;
}

function resetEvidence(agent: AgentTurns, row: TurnRow): boolean {
  return agent.awaitingCompletion === true || (agent.sawWorking && row.stateSeq !== undefined);
}

function fallbackFinished(agent: AgentTurns, row: TurnRow): boolean {
  const sequence = row.stateSeq;
  // An older list reaching the consumer after a newer status event carries a sequence already recorded.
  if (sequence !== undefined && agent.stateSeq !== undefined && sequence <= agent.stateSeq) return false;
  // Idle also follows a startup trust prompt (blocked, never working), so it counts only after a working status.
  const worked = row.status === "idle" ? agent.ranTurn : working(agent.status) || agent.sawWorking;
  const finished = FALLBACK_FINISHES.has(row.status) && sequence !== undefined && worked;
  agent.status = row.status;
  agent.stateSeq = sequence;
  agent.sawWorking = working(row.status);
  agent.ranTurn = row.hasSession && (row.status === "working" || (working(row.status) && agent.ranTurn));
  return finished;
}
