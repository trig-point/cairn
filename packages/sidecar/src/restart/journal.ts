import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { RESUME_SESSION_ID_PATTERN } from "@cairn/contract";
import type { LeaseCaller } from "../lease/index.ts";

export type RestartProcess = Readonly<{ pid: number; startedAtMs: number }>;
type RestartAction = "agent.prompt" | "pane.input" | "pane.keys" | "agent.start";
export type RestartPhase = "wrap-up" | "escape" | "exit-text" | "enter" | "relaunch";
export type RestartEffect = Readonly<{ id: string; action: RestartAction; paneId: string; admit(caller?: LeaseCaller, resumeSessionId?: string, canDispatch?: () => boolean): boolean }>;
export type RestartAdmission = Readonly<{
  canWrite(): boolean;
  effect(phase: RestartPhase): RestartEffect | undefined;
  acknowledge(effect: RestartEffect): void;
  prior(process: RestartProcess): void;
  stopped(process: RestartProcess): void;
  complete(effect: RestartEffect, process: RestartProcess): void;
  finish(approvalExpired?: boolean): void;
}>;

type StoredEffect = Readonly<{ id: string; phase: RestartPhase }>;
const phases: ReadonlySet<string> = new Set<RestartPhase>(["wrap-up", "escape", "exit-text", "enter", "relaunch"]);
type RestartRecord = Readonly<{
  schema: 1;
  paneId: string;
  terminalId: string;
  sessionId: string;
  effects: readonly StoredEffect[];
  prior?: RestartProcess;
  stopped?: RestartProcess;
  completed?: Readonly<{ effectId: string; process: RestartProcess }>;
  settledOnExpiry?: true;
  settledBeforeEnter?: true;
}>;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function processIdentity(value: unknown): value is RestartProcess {
  return object(value) && typeof value.pid === "number" && Number.isSafeInteger(value.pid) && value.pid > 0
    && typeof value.startedAtMs === "number" && Number.isFinite(value.startedAtMs) && value.startedAtMs > 0;
}

function readable(value: unknown): value is RestartRecord {
  return object(value) && value.schema === 1 && text(value.paneId) && text(value.terminalId) && text(value.sessionId) && RESUME_SESSION_ID_PATTERN.test(value.sessionId)
    && Array.isArray(value.effects) && value.effects.every((effect: unknown) => object(effect) && text(effect.id) && RESUME_SESSION_ID_PATTERN.test(effect.id)
      && text(effect.phase) && phases.has(effect.phase))
    && (value.prior === undefined || processIdentity(value.prior))
    && (value.stopped === undefined || processIdentity(value.stopped))
    && (value.settledOnExpiry === undefined || value.settledOnExpiry === true)
    && (value.settledBeforeEnter === undefined || value.settledBeforeEnter === true)
    && (value.completed === undefined || (object(value.completed)
      && text(value.completed.effectId) && processIdentity(value.completed.process)));
}

type LiveRestart = { record: RestartRecord; effect?: RestartEffect; canWrite(): boolean };

function settled(record: RestartRecord): boolean {
  if (record.settledOnExpiry === true || record.settledBeforeEnter === true) return true;
  if (record.effects.length === 0) return record.stopped === undefined && record.completed === undefined;
  const [text, enter, relaunch] = record.effects.slice(-3);
  return record.completed !== undefined && record.stopped !== undefined && record.prior !== undefined
    && sameProcess(record.prior, record.stopped) && text?.phase === "exit-text" && enter?.phase === "enter"
    && relaunch?.phase === "relaunch" && relaunch.id === record.completed.effectId
    && record.effects.slice(0, -3).every(effect => effect.phase === "wrap-up" || effect.phase === "escape")
    && new Set(record.effects.map(effect => effect.id)).size === record.effects.length
    && differentProcess(record.stopped, record.completed.process);
}

function writesSettled(record: RestartRecord, dispatched: ReadonlySet<string>, acknowledged: ReadonlySet<string>): boolean {
  return record.effects.every(({ id, phase }) => {
    if (!dispatched.has(id)) return true;
    if (!acknowledged.has(id) || phase === "relaunch") return false;
    return phase !== "enter" || (record.prior !== undefined && record.stopped !== undefined
      && sameProcess(record.prior, record.stopped));
  });
}

export function sameProcess(left: RestartProcess, right: RestartProcess): boolean {
  return left.pid === right.pid && left.startedAtMs === right.startedAtMs;
}

function actionFor(phase: RestartPhase): RestartAction {
  switch (phase) {
    case "wrap-up": return "agent.prompt";
    case "exit-text": return "pane.input";
    case "relaunch": return "agent.start";
    case "escape":
    case "enter": return "pane.keys";
  }
}

export function differentProcess(prior: RestartProcess, replacement: RestartProcess): boolean {
  return replacement.startedAtMs >= prior.startedAtMs
    && !sameProcess(prior, replacement);
}

export class RestartJournal {
  readonly #database: DatabaseSync;
  readonly #live = new Map<string, LiveRestart>();

  public constructor(database: DatabaseSync) {
    this.#database = database;
    if (!database.prepare("PRAGMA table_info(bulk_move_restarts)").all().some(({ name }) => name === "record")) {
      database.exec("ALTER TABLE bulk_move_restarts ADD COLUMN record TEXT");
    }
    for (const row of database.prepare("SELECT node_id, restart_id, record FROM bulk_move_restarts").all()) {
      if (typeof row.record !== "string") continue;
      let value: unknown;
      try { value = JSON.parse(row.record); } catch { continue; }
      if (readable(value) && settled(value)) this.#remove(String(row.node_id), String(row.restart_id), row.record);
    }
  }

  public pending(nodeId: string): boolean {
    return this.#database.prepare("SELECT 1 FROM bulk_move_restarts WHERE node_id = ? LIMIT 1").get(nodeId) !== undefined;
  }

  public permits(nodeId: string, action: string, paneId: string | undefined, effect: RestartEffect | undefined): boolean {
    const live = this.#live.get(nodeId);
    return effect !== undefined && live?.effect === effect && effect.action === action && effect.paneId === paneId && live.canWrite();
  }

  public start(nodeId: string, target: Pick<RestartRecord, "paneId" | "terminalId" | "sessionId">, canWrite: () => boolean, authorization?: {
    caller: LeaseCaller;
    allows(phase: RestartPhase, dispatching?: boolean): boolean;
  }): RestartAdmission | undefined {
    if (this.pending(nodeId)) return undefined;
    const restartId = randomUUID();
    const record: RestartRecord = { schema: 1, ...target, effects: [] };
    this.#database.prepare("INSERT INTO bulk_move_restarts (node_id, restart_id, record) VALUES (?, ?, ?)")
      .run(nodeId, restartId, JSON.stringify(record));
    const live: LiveRestart = { record, canWrite };
    this.#live.set(nodeId, live);
    const dispatchedEffects = new Set<string>();
    const acknowledged = new Set<string>();
    let enterRequested = false;
    const update = (next: RestartRecord): void => {
      const changed = this.#database.prepare("UPDATE bulk_move_restarts SET record = ? WHERE node_id = ? AND restart_id = ? AND record = ?")
        .run(JSON.stringify(next), nodeId, restartId, JSON.stringify(live.record));
      if (changed.changes !== 1) throw new Error("Restart record changed");
      live.record = next;
    };
    return {
      canWrite,
      effect: (phase) => {
        enterRequested ||= phase === "enter";
        if (!canWrite() || authorization?.allows(phase) === false
          || (phase === "relaunch" && live.record.stopped === undefined)) return undefined;
        const action = actionFor(phase);
        let dispatched = false;
        const effect: RestartEffect = { id: randomUUID(), action, paneId: target.paneId, admit: (caller, resumeSessionId, canDispatch) => {
          if (authorization !== undefined && (caller?.ownerId !== authorization.caller.ownerId || caller.epoch !== authorization.caller.epoch
            || caller.sessionKey.nodeId !== nodeId || caller.sessionKey.sessionId !== target.sessionId
            || (phase === "relaunch" && resumeSessionId !== target.sessionId) || !authorization.allows(phase, true))) return false;
          if (dispatched || !this.permits(nodeId, action, target.paneId, effect)) return false;
          const stored = this.#database.prepare("SELECT record FROM bulk_move_restarts WHERE node_id = ? AND restart_id = ?")
            .get(nodeId, restartId);
          // The journal read can outlast approval or the action budget.
          if (stored?.record !== JSON.stringify(live.record) || canDispatch?.() === false) return false;
          dispatched = true;
          dispatchedEffects.add(effect.id);
          return true;
        } };
        update({ ...live.record, effects: [...live.record.effects, { id: effect.id, phase }] });
        live.effect = effect;
        return effect;
      },
      acknowledge: (effect) => {
        if (live.effect === effect && dispatchedEffects.has(effect.id)) acknowledged.add(effect.id);
      },
      prior: (process) => update({ ...live.record, prior: process }),
      stopped: (process) => update({ ...live.record, stopped: process }),
      complete: (effect, process) => {
        const next = { ...live.record, completed: { effectId: effect.id, process } };
        if (live.effect !== effect || !dispatchedEffects.has(effect.id) || !canWrite() || !readable(next) || !settled(next)) throw new Error("Restart completion unverified");
        update(next);
      },
      finish: (approvalExpired) => {
        this.#live.delete(nodeId);
        const confirmedBeforeStop = live.record.effects.every(({ id, phase }) =>
          (phase === "wrap-up" || phase === "escape") && acknowledged.has(id));
        // Enter can stop the agent even if its reply never comes back.
        const exitTextAcknowledged = live.record.effects.some(({ id, phase }) => phase === "exit-text" && acknowledged.has(id));
        const enterUnsent = (enterRequested || exitTextAcknowledged)
          && !live.record.effects.some(({ id, phase }) => phase === "enter" && dispatchedEffects.has(id));
        if ((approvalExpired === true || enterUnsent) && !settled(live.record)
          && writesSettled(live.record, dispatchedEffects, acknowledged)) {
          update(approvalExpired === true ? { ...live.record, settledOnExpiry: true } : { ...live.record, settledBeforeEnter: true });
        }
        if (settled(live.record) || confirmedBeforeStop) this.#remove(nodeId, restartId, JSON.stringify(live.record));
      },
    };
  }

  #remove(nodeId: string, restartId: string, expected: string): void {
    this.#database.prepare("DELETE FROM bulk_move_restarts WHERE node_id = ? AND restart_id = ? AND record = ?")
      .run(nodeId, restartId, expected);
  }
}
