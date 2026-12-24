import { randomUUID } from "node:crypto";
import type { LeaseCaller } from "../lease/index.ts";

export type RestartProcess = Readonly<{ pid: number; startedAtMs: number }>;
type RestartAction = "agent.prompt" | "pane.input" | "pane.keys" | "agent.start";
export type RestartPhase = "wrap-up" | "escape" | "exit-text" | "enter" | "relaunch";
export type RestartEffect = Readonly<{ id: string; action: RestartAction; paneId: string; admit(caller?: LeaseCaller, resumeSessionId?: string, canDispatch?: () => boolean): boolean }>;
export type RestartAdmission = Readonly<{
  canWrite(): boolean;
  effect(phase: RestartPhase): RestartEffect | undefined;
  stopped(): void;
  finish(): void;
}>;

type RunningSwitch = { sessionId: string; effect?: RestartEffect; canWrite(): boolean };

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

/**
 * The switches running now, one per pane. Held in memory only: nothing brings an agent back from a
 * record, so a stored one could only keep refusing work after its switch had ended.
 */
export class RestartHolds {
  readonly #nodes = new Map<string, Map<string, RunningSwitch>>();

  public running(nodeId: string): boolean {
    return this.#nodes.has(nodeId);
  }

  /** A second agent on the conversation would corrupt it, so the session is held as the pane is. */
  public holds(nodeId: string, paneId: string | undefined, sessionId: string | undefined): boolean {
    return [...this.#nodes.get(nodeId) ?? []].some(([pane, running]) => pane === paneId || running.sessionId === sessionId);
  }

  public refusesStart(nodeId: string, paneId: string | undefined, resumeSessionId: string | undefined,
    effect: RestartEffect | undefined): boolean {
    return this.holds(nodeId, paneId, resumeSessionId) && !this.permits(nodeId, "agent.start", paneId, effect);
  }

  public permits(nodeId: string, action: string, paneId: string | undefined, effect: RestartEffect | undefined): boolean {
    if (effect === undefined || paneId === undefined || effect.paneId !== paneId || effect.action !== action) return false;
    const running = this.#nodes.get(nodeId)?.get(paneId);
    return running?.effect === effect && running.canWrite();
  }

  public start(nodeId: string, target: Readonly<{ paneId: string; sessionId: string }>, canWrite: () => boolean, authorization?: {
    caller: LeaseCaller;
    allows(phase: RestartPhase, dispatching?: boolean): boolean;
  }): RestartAdmission | undefined {
    const { paneId, sessionId } = target;
    if (this.holds(nodeId, paneId, sessionId)) return undefined;
    const running: RunningSwitch = { sessionId, canWrite };
    const panes = this.#nodes.get(nodeId) ?? new Map<string, RunningSwitch>();
    this.#nodes.set(nodeId, panes.set(paneId, running));
    let stopSeen = false;
    return {
      canWrite,
      effect: (phase) => {
        if (!canWrite() || authorization?.allows(phase) === false || (phase === "relaunch" && !stopSeen)) return undefined;
        const action = actionFor(phase);
        let dispatched = false;
        const effect: RestartEffect = { id: randomUUID(), action, paneId, admit: (caller, resumeSessionId, canDispatch) => {
          if (authorization !== undefined && (caller?.ownerId !== authorization.caller.ownerId || caller.epoch !== authorization.caller.epoch
            || caller.sessionKey.nodeId !== nodeId || caller.sessionKey.sessionId !== sessionId
            || (phase === "relaunch" && resumeSessionId !== sessionId) || !authorization.allows(phase, true))) return false;
          // The deadline is read last: the checks before it can outlast the action budget.
          if (dispatched || !this.permits(nodeId, action, paneId, effect) || canDispatch?.() === false) return false;
          dispatched = true;
          return true;
        } };
        running.effect = effect;
        return effect;
      },
      stopped: () => { stopSeen = true; },
      finish: () => {
        const current = this.#nodes.get(nodeId);
        if (current?.get(paneId) !== running) return;
        current.delete(paneId);
        if (current.size === 0) this.#nodes.delete(nodeId);
      },
    };
  }
}
