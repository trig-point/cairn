import type { AgentRow } from "../../shared/fleet/model.ts";
import type { LeaseKey, LeaseStateStore } from "../lease/index.ts";
import type {
  AgentModelRestartOutcome,
  AgentPermissionMode,
  AgentRestartOutcome,
  AgentRole,
  CodexSpeed,
  ErrorMessage,
  ModelPair,
  ServerMessage,
  SupportedAgentKind,
} from "@cairn/contract";

export interface RestartTarget {
  readonly nodeId: string;
  readonly agentId: string;
  readonly occurrenceId: string;
}

/**
 * "sending": the switch is on the wire and runs until the sidecar answers, minutes for a busy agent.
 * "switching": the agent's machine has the switch saved, and the row says how it goes. "ended": it did not switch.
 */
type RestartStatus = "claiming" | "sending" | "switching" | "restarted" | "refused" | "failed" | "ended";

type RestartErrorCode = ErrorMessage["code"] | "not-sent" | "answer-lost" | "not-connected";

export interface RestartRecord extends RestartTarget {
  readonly permissionMode: AgentPermissionMode;
  readonly codexSpeed?: CodexSpeed;
  readonly modelPair?: ModelPair;
  /** The switch standing on the row when this pick began, never mistaken for this pick. */
  readonly previousSwitchId?: string;
  /** The role asked for by a restart for the role; only the agent's start role shows that it happened. */
  readonly forRole?: AgentRole;
  /** The row has shown that restart's switch, or the agent away. */
  readonly shown?: true;
  readonly traced?: true;
  readonly agentKind: SupportedAgentKind | undefined;
  /** Kept for the rail's notice once the agent's own row has gone. */
  readonly agentName: string;
  readonly status: RestartStatus;
  readonly requestId?: string;
  readonly outcome?: AgentRestartOutcome | AgentModelRestartOutcome;
  /** The saved switch this click made. */
  readonly switchId?: string;
  readonly errorCode?: RestartErrorCode;
  readonly errorMessage?: string;
  readonly sessionId?: string;
  /** The switch was cancelled, which the row says in its own words. */
  readonly cancelled?: true;
  /** The session lease the switch writes under, captured when it began: a restarting row may read sessionless. */
  readonly lease?: LeaseKey;
  /** Set once the page has asked for that lease, so an unclaimed reading after it means refused. */
  readonly claimSent?: true;
}

/** The menu items, by the mode each switches to. */
export const RESTART_MENU_LABELS = {
  bypass: "Switch to bypass permissions",
  default: "Switch to default permissions",
} as const satisfies Readonly<Record<AgentPermissionMode, string>>;

/** The operator's words for each outcome; the Record type refuses a missing or extra one. */
const RESTART_OUTCOME_WORDS = {
  switching: "Switching",
  "unsent-text": "Input box has unsent text",
  "same-mode": "Already in that mode",
  "no-conversation": "No conversation to resume",
  "conversation-unreadable": "Conversation unreadable",
  "conversation-saved-twice": "Conversation saved twice",
  "bypass-not-allowed": "Bypass not allowed here",
  unsupported: "Can't restart this agent",
  "no-name": "Give it a name first",
  "not-read-yet": "Not read yet, try again",
  "profile-pinned": "Profile pinned or unreadable",
  "home-folder": "Claude can't restart in the home folder",
  "in-progress": "Already restarting",
  "wrap-up-timeout": "Agent kept working",
} as const satisfies Readonly<Record<AgentRestartOutcome, string>>;

export const MODEL_RESTART_OUTCOME_WORDS = {
  switching: "Switching",
  working: "Agent is busy",
  draft: "Input box is not empty",
  "background-task": "A background task is running",
  queued: "A message is queued",
  question: "A question is waiting",
  "in-progress": "A switch is already open",
  "same-pair": "Already runs that model",
  "model-not-served": "That model is not served here",
  "models-unread": "Model list unread",
  "model-not-passed": "The start would not pass the model",
  "mode-unread": "Cairn can't read this agent's permission mode",
  "screen-unread": "Input box unreadable",
  "bypass-not-allowed": "Bypass not allowed here",
  "no-conversation": "No conversation to resume",
  "conversation-unreadable": "Conversation unreadable",
  "conversation-saved-twice": "Conversation saved twice",
  "no-name": "Give it a name first",
  unsupported: "Can't switch this agent's model",
} as const satisfies Readonly<Record<AgentModelRestartOutcome, string>>;

function failureWords(errorCode: RestartRecord["errorCode"]): string {
  switch (errorCode) {
    case "machine-not-connected":
      return "Machine offline";
    case "target-not-found":
      return "Agent gone";
    case "unknown-message-type":
      return "Plane can't restart agents";
    case "not-connected":
      return "Pane not connected";
    case "operator-session-required":
      return "Operator sign-in required";
    case "not-sent":
      return "Restart not sent";
    case "answer-lost":
      return "Restart outcome unknown";
    default:
      return "Restart failed";
  }
}

/** The agent a switch names: its launch and its session, which picks the lease. */
export interface RestartSubject {
  readonly machine: string;
  readonly id: string;
  readonly occurrenceId?: string | undefined;
  readonly sessionId: string | null;
  readonly agentKind?: SupportedAgentKind | undefined;
  readonly name: string;
  readonly agentSwitch: AgentRow["agentSwitch"];
  readonly away: AgentRow["away"];
  readonly startedRole?: AgentRow["startedRole"];
  /** The mode the row is marked with. */
  readonly bypass: boolean;
  readonly livePermissionMode?: AgentRow["livePermissionMode"];
  readonly codexSpeed?: CodexSpeed | undefined;
  readonly model?: AgentRow["model"];
  readonly effort?: AgentRow["effort"];
  readonly modelSource?: AgentRow["modelSource"];
}

/** What a switch needs from a fleet row. */
export function restartSubjectOf(row: AgentRow): RestartSubject {
  return { machine: row.machine, id: row.id, occurrenceId: row.occurrenceId, sessionId: row.sessionId, agentKind: row.agentKind,
    name: row.name, agentSwitch: row.agentSwitch, away: row.away, startedRole: row.startedRole,
    livePermissionMode: row.livePermissionMode, codexSpeed: row.codexSpeed, model: row.model, effort: row.effort,
    modelSource: row.modelSource, bypass: (row.livePermissionMode ?? row.permissionMode) === "bypass" };
}

export function beginSwitch(store: RestartStateStore, target: RestartTarget, permissionMode: AgentPermissionMode, subject: RestartSubject,
  lease: LeaseKey, forRole?: AgentRole): void {
  store.begin(target, permissionMode, subject.agentKind, subject.name, lease, forRole);
}

function endedNotice(record: RestartRecord): string {
  if (record.modelPair !== undefined) return record.cancelled === true ? "Model switch cancelled" : "Model not switched";
  if (record.forRole !== undefined) return record.cancelled === true ? "Restart cancelled" : "Not restarted";
  return record.cancelled === true ? "Switch cancelled" : "Not switched";
}

function refusedNotice(record: RestartRecord): string | null {
  if (record.outcome === undefined) return null;
  if (record.modelPair !== undefined) return MODEL_RESTART_OUTCOME_WORDS[record.outcome as AgentModelRestartOutcome];
  return record.forRole !== undefined && record.outcome === "same-mode" ? "No new role" : RESTART_OUTCOME_WORDS[record.outcome as AgentRestartOutcome];
}

/** The one short label beside the row, or null while there is nothing to say. */
export function restartNotice(record: RestartRecord | undefined): string | null {
  if (record === undefined) {
    return null;
  }
  switch (record.status) {
    case "claiming":
    case "sending":
      return "Restarting";
    case "switching":
      return null;
    case "ended":
      return endedNotice(record);
    case "restarted":
      return null;
    case "refused":
      return refusedNotice(record);
    case "failed":
      // A refused switch comes as one plain line of its own.
      return record.errorCode === "spawn-failed" && record.errorMessage !== undefined
        ? record.errorMessage : failureWords(record.errorCode);
  }
}

/** What the label's tooltip adds: a failure's message. */
export function restartDetail(record: RestartRecord | undefined): string | undefined {
  return record?.status === "failed" ? record.errorMessage : undefined;
}

function withoutError(record: RestartRecord): RestartRecord {
  const answered = { ...record };
  delete answered.errorCode;
  return answered;
}

/** Claims the input back where nobody else is known to hold it, which after a reconnect reads as unknown. */
export function claimAfterSwitch(lease: Readonly<{ store: Pick<LeaseStateStore, "get">; claimLease(key: LeaseKey): unknown }>, key: LeaseKey): void {
  const state = lease.store.get(key);
  if (state.kind === "unclaimed" || (state.kind === "lease-unknown" && state.reason === "connection-lost")) lease.claimLease(key);
}

/** A switch whose answer was lost with the connection. */
export function awaitsRow(record: RestartRecord): boolean {
  return record.status === "failed" && record.errorCode === "answer-lost";
}

export function restartInFlight(record: RestartRecord | undefined): boolean {
  return record?.status === "claiming" || record?.status === "sending";
}

export type RestartStateListener = () => void;

type SwitchReading = Readonly<Pick<RestartSubject, "sessionId" | "agentSwitch" | "away" | "bypass" | "startedRole" | "livePermissionMode" | "codexSpeed" | "model" | "effort" | "modelSource">>;

const samePair = (left: ModelPair, right: ModelPair): boolean => left.model === right.model && left.effort === right.effort;
const switchTarget = (launch: NonNullable<NonNullable<AgentRow["agentSwitch"]>["launch"]>): ModelPair =>
  launch.next === "from" && launch.from !== undefined ? launch.from : launch.to;
function matchesModelSwitch(record: RestartRecord, saved: AgentRow["agentSwitch"]): boolean {
  if (saved?.launch === undefined || record.modelPair === undefined) return false;
  if (!samePair(switchTarget(saved.launch), record.modelPair)) return false;
  return record.switchId !== undefined ? saved.id === record.switchId
    : record.previousSwitchId === undefined || saved.id !== record.previousSwitchId;
}

function waitingForRole(record: RestartRecord): boolean {
  return record.forRole !== undefined && record.shown !== true;
}

const MUSE_MODE_WAIT_MS = 15_000;

function waitingForMuseSwitch(record: RestartRecord, row: SwitchReading): boolean {
  return record.agentKind === "muse" && (row.livePermissionMode === undefined
    || (record.switchId === undefined && row.livePermissionMode !== record.permissionMode));
}

function waitingForLiveSetting(record: RestartRecord, row: SwitchReading): boolean {
  return record.codexSpeed === undefined ? waitingForMuseSwitch(record, row) : row.codexSpeed !== record.codexSpeed;
}

function tookEffect({ agentKind, forRole, permissionMode, codexSpeed, modelPair }: RestartRecord, row: SwitchReading): boolean {
  if (modelPair !== undefined) {
    return row.modelSource !== "unconfirmed" && row.model === modelPair.model
      && (modelPair.effort === null || row.effort === modelPair.effort);
  }
  if (codexSpeed !== undefined) return row.codexSpeed === codexSpeed;
  const { bypass, startedRole, livePermissionMode } = row;
  if (agentKind === "muse") return livePermissionMode === permissionMode;
  return forRole === undefined ? bypass === (permissionMode === "bypass") : startedRole === forRole;
}

/** A restart for the role whose switch no row has shown may be long over, so it keeps no click off. */
export function holdsForSwitch(record: RestartRecord | undefined): boolean {
  return record?.status === "switching" && ((record.forRole === undefined && record.modelPair === undefined) || record.shown === true);
}

function recordKey(target: Pick<RestartTarget, "nodeId" | "agentId">): string {
  return `${target.nodeId}\u0000${target.agentId}`;
}

/**
 * One switch per agent at a time, keyed by machine and terminal, because the launch changes
 * under the switch while the terminal stays.
 */
export class RestartStateStore {
  private readonly records = new Map<string, RestartRecord>();
  private readonly modeWaits = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly listeners = new Set<RestartStateListener>();
  private listed: readonly RestartRecord[] = [];

  public subscribe(listener: RestartStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public get(target: Pick<RestartTarget, "nodeId" | "agentId">): RestartRecord | undefined {
    return this.records.get(recordKey(target));
  }

  /** Every switch the page still has something to say about; the same array until one changes. */
  public readonly list = (): readonly RestartRecord[] => this.listed;

  /** False while a switch of the same agent is still in flight. */
  public begin(
    target: RestartTarget,
    permissionMode: AgentPermissionMode,
    agentKind: SupportedAgentKind | undefined,
    agentName: string,
    lease?: LeaseKey,
    forRole?: AgentRole,
    codexSpeed?: CodexSpeed,
    modelPair?: ModelPair,
    previousSwitchId?: string,
  ): boolean {
    const held = this.get(target);
    // A saved switch keeps the input the page gives back when it is done.
    if (restartInFlight(held) || holdsForSwitch(held)) {
      return false;
    }
    this.set({ ...target, permissionMode, agentKind, agentName, status: "claiming",
      ...(codexSpeed === undefined ? {} : { codexSpeed }),
      ...(modelPair === undefined ? {} : { modelPair }),
      ...(previousSwitchId === undefined ? {} : { previousSwitchId }),
      ...(lease === undefined ? {} : { lease }), ...(forRole === undefined ? {} : { forRole }) });
    return true;
  }

  public markClaimSent(target: Pick<RestartTarget, "nodeId" | "agentId">): void {
    const record = this.get(target);
    if (record?.status !== "claiming" || record.claimSent === true) {
      return;
    }
    this.set({ ...record, claimSent: true });
  }

  public markSending(target: RestartTarget, requestId: string): void {
    const record = this.get(target);
    if (record?.status !== "claiming") {
      return;
    }
    this.set({ ...record, status: "sending", requestId });
  }

  public fail(target: Pick<RestartTarget, "nodeId" | "agentId">, errorCode: RestartErrorCode): void {
    const record = this.get(target);
    if (!restartInFlight(record) || record === undefined) {
      return;
    }
    this.set({ ...record, status: "failed", errorCode });
  }

  public receive(message: ServerMessage): boolean {
    if (message.type !== "agent.restart.result" && message.type !== "agent.model.restart.result"
      && message.type !== "agent.speed.restart.result" && message.type !== "error") {
      return false;
    }
    const record = this.findSending(message.requestId, message.type === "agent.model.restart.result");
    if (record === undefined) {
      return false;
    }
    if (message.type === "error") {
      this.set({ ...record, status: "failed", errorCode: message.code, errorMessage: message.message });
      return true;
    }
    this.set({
      ...record,
      status: message.outcome === "switching" ? message.outcome : "refused",
      outcome: message.outcome,
      ...(message.switchId === undefined ? {} : { switchId: message.switchId }),
      ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }),
    });
    return true;
  }

  /**
   * Judges a saved switch from its row once the switch is gone: done only where the same conversation is
   * back in the wanted mode. Returns the lease to claim back then, at most once. The launch is no sign:
   * a fast start can keep it.
   */
  public settleSwitch(
    target: Pick<RestartTarget, "nodeId" | "agentId">,
    row: SwitchReading,
  ): Readonly<{ nodeId: string; sessionId: string }> | undefined {
    let record = this.get(target);
    const saved = row.agentSwitch;
    if (record?.status === "refused" && record.modelPair !== undefined && saved === undefined
      && (record.outcome === "in-progress" || tookEffect(record, row) || (record.previousSwitchId !== undefined && row.modelSource === "live"))) {
      this.clear(target);
      return undefined;
    }
    const lostSession = record?.lease?.sessionId ?? record?.sessionId;
    if (record !== undefined && awaitsRow(record) && lostSession !== undefined) {
      if (record.modelPair !== undefined) return this.applyModelRow(record, row, lostSession, true);
      const found = this.pickUpLost(record, lostSession, row);
      if (found === "restarted") return { nodeId: record.nodeId, sessionId: lostSession };
      record = found;
    }
    if (record?.status !== "switching" || record.sessionId === undefined) {
      return undefined;
    }
    const { sessionId } = record;
    record = this.adoptLateSwitch(record, row);
    const mine = saved !== undefined && saved.id === record.switchId;
    if (record.modelPair !== undefined) return this.applyModelRow(record, row, sessionId, false);
    if ((mine && saved.state !== "closed") || row.away === true || row.sessionId === null) {
      if (record.forRole !== undefined && record.shown !== true && (mine || row.away === true)) this.set({ ...record, shown: true });
      return undefined;
    }
    // A cancelled switch ended nothing, so the input of the same conversation goes back too.
    if (mine && saved.reason === "cancelled" && row.sessionId === sessionId) {
      this.set({ ...record, status: "ended", cancelled: true });
      return { nodeId: record.nodeId, sessionId };
    }
    return this.settleNonModelSwitch(record, row, sessionId, mine, row.sessionId === sessionId);
  }

  private applyModelRow(record: RestartRecord, row: SwitchReading, sessionId: string, lost: boolean): Readonly<{ nodeId: string; sessionId: string }> | undefined {
    const saved = row.agentSwitch;
    const same = row.sessionId === sessionId;
    const base = lost ? withoutError(record) : record;
    if (saved !== undefined) return this.applySavedModelRow(record, base, saved, sessionId, same, lost);
    if (row.away === true || row.sessionId === null) return undefined;
    if (same && tookEffect(record, row)) {
      this.set({ ...base, status: "restarted", sessionId });
      return { nodeId: record.nodeId, sessionId };
    }
    if (!same || (row.modelSource === "live" && record.traced === true)) {
      if (!lost) this.set({ ...base, status: "ended" });
      return undefined;
    }
    if (record.switchId !== undefined && row.modelSource === "unconfirmed") {
      this.clearModeWait(recordKey(record));
      if (lost || record.status !== "switching" || record.shown === true || record.traced !== true || record.sessionId !== sessionId) {
        const next: RestartRecord = { ...base, status: "switching", sessionId, traced: true };
        delete (next as { shown?: true }).shown;
        this.set(next);
      }
      return undefined;
    }
    if (record.shown === true && !lost) {
      this.set({ ...base, status: "restarted", sessionId });
      return { nodeId: record.nodeId, sessionId };
    }
    if (!lost) this.waitForMode(record);
    return undefined;
  }

  private applySavedModelRow(record: RestartRecord, base: RestartRecord, saved: NonNullable<AgentRow["agentSwitch"]>,
    sessionId: string, same: boolean, lost: boolean): Readonly<{ nodeId: string; sessionId: string }> | undefined {
    if (saved.state === "closed" && (saved.id === record.switchId || matchesModelSwitch(record, saved))) {
      const cancelled = saved.reason === "cancelled";
      this.set({ ...base, status: "ended", sessionId, switchId: saved.id, ...(cancelled ? { cancelled: true } : {}) });
      return !lost && cancelled && same ? { nodeId: record.nodeId, sessionId } : undefined;
    }
    if (!matchesModelSwitch(record, saved)) {
      if (!lost && saved.id === record.switchId) this.set({ ...base, status: "ended" });
      return undefined;
    }
    if (saved.state === "switched") {
      this.set({ ...base, status: "restarted", sessionId, switchId: saved.id, shown: true });
      return { nodeId: record.nodeId, sessionId };
    }
    if (lost || record.shown !== true || record.traced !== true) this.set({ ...base, status: "switching", sessionId, switchId: saved.id, shown: true, traced: true });
    return undefined;
  }

  private settleNonModelSwitch(record: RestartRecord, row: SwitchReading, sessionId: string, mine: boolean,
    same: boolean): Readonly<{ nodeId: string; sessionId: string }> | undefined {
    if (same && !mine && waitingForLiveSetting(record, row)) {
      this.waitForMode(record);
      return undefined;
    }
    const done = same && tookEffect(record, row) && (record.forRole !== undefined || !mine);
    if (!done) {
      // Before the list has shown a restart for the role, the row still reads as before the click.
      if (same && !mine && waitingForRole(record)) return undefined;
      this.set({ ...record, status: "ended" });
      return undefined;
    }
    this.set({ ...record, status: "restarted" });
    return { nodeId: record.nodeId, sessionId };
  }

  private adoptLateSwitch(record: RestartRecord, row: SwitchReading): RestartRecord {
    const saved = row.agentSwitch;
    if (record.agentKind !== "muse" || saved === undefined) return record;
    if (record.switchId === undefined && (row.sessionId === null || row.sessionId === record.sessionId)
      && saved.permissionMode === record.permissionMode) {
      record = { ...record, switchId: saved.id };
      this.set(record);
    }
    if (saved.id === record.switchId && saved.state !== "closed") this.clearModeWait(recordKey(record));
    return record;
  }

  /** A lost connection drops the answer, so the row is all that tells how the switch went. */
  private pickUpLost(record: RestartRecord, sessionId: string, row: Parameters<RestartStateStore["settleSwitch"]>[1]): RestartRecord | "restarted" {
    const saved = row.agentSwitch;
    if (saved !== undefined && saved.launch === undefined && saved.codexSpeed === record.codexSpeed
      && (record.codexSpeed !== undefined
        || (record.forRole !== undefined ? saved.forRole === true : saved.permissionMode === record.permissionMode))) {
      const found: RestartRecord = { ...withoutError(record), status: "switching", sessionId, switchId: saved.id };
      this.set(found);
      return found;
    }
    if (saved !== undefined || row.away === true || row.sessionId !== sessionId) return record;
    if (waitingForMuseSwitch(record, row)) {
      const waiting: RestartRecord = { ...withoutError(record), status: "switching", sessionId };
      this.set(waiting);
      return waiting;
    }
    if (!tookEffect(record, row)) return record;
    this.set({ ...withoutError(record), status: "restarted", sessionId });
    return "restarted";
  }

  public clear(target: Pick<RestartTarget, "nodeId" | "agentId">): void {
    const key = recordKey(target);
    this.clearModeWait(key);
    if (this.records.delete(key)) {
      this.publish();
    }
  }

  /** A switch already on the wire keeps running on the sidecar; only its answer is lost. */
  public markConnectionLost(): void {
    let changed = false;
    for (const [key, record] of this.records) {
      if (restartInFlight(record)) {
        this.records.set(key, { ...record, status: "failed", errorCode: record.status === "sending" ? "answer-lost" : "not-sent" });
        changed = true;
      }
    }
    if (changed) {
      this.publish();
    }
  }

  private findSending(requestId: string | undefined, allowLate = false): RestartRecord | undefined {
    for (const record of this.records.values()) {
      if (record.requestId === requestId && (record.status === "sending"
        || (allowLate && record.modelPair !== undefined && awaitsRow(record)))) {
        return record;
      }
    }
    return undefined;
  }

  private waitForMode(record: RestartRecord): void {
    const key = recordKey(record);
    if (this.modeWaits.has(key)) return;
    const timer = setTimeout(() => {
      const current = this.records.get(key);
      if (current?.status !== "switching") return;
      this.set(current.modelPair === undefined
        ? { ...current, status: "ended" }
        : { ...current, status: "failed", errorCode: "answer-lost" });
    }, MUSE_MODE_WAIT_MS);
    this.modeWaits.set(key, timer);
  }

  private clearModeWait(key: string): void {
    const timer = this.modeWaits.get(key);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.modeWaits.delete(key);
  }

  private set(record: RestartRecord): void {
    const key = recordKey(record);
    if (record.status !== "switching" || record.shown === true) this.clearModeWait(key);
    this.records.set(key, record);
    this.publish();
  }

  private publish(): void {
    this.listed = [...this.records.values()];
    for (const listener of this.listeners) {
      listener();
    }
  }
}
