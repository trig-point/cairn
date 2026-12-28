import type { AgentRow } from "../../shared/fleet/model.ts";
import type { LeaseKey, LeaseStateStore } from "../lease/index.ts";
import type {
  AgentPermissionMode,
  AgentRestartOutcome,
  ErrorMessage,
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
  readonly agentKind: SupportedAgentKind | undefined;
  /** Kept for the rail's notice once the agent's own row has gone. */
  readonly agentName: string;
  /** The agent ran on a paid key, so no line that resumes it by hand: that would bill the subscriptions. */
  readonly paid?: true;
  readonly status: RestartStatus;
  readonly requestId?: string;
  readonly outcome?: AgentRestartOutcome;
  /** The saved switch this click made. */
  readonly switchId?: string;
  readonly errorCode?: RestartErrorCode;
  readonly errorMessage?: string;
  readonly sessionId?: string;
  readonly startCode?: string;
  readonly droppedFlags?: readonly string[];
  /** Set once the page has claimed the session's lease back after a switch that worked. */
  readonly leaseReclaimed?: true;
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
  restarted: "Restarted",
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
  "exit-not-entered": "/exit may be in the input box",
  "in-progress": "Already restarting",
  "wrap-up-timeout": "Agent kept working",
  "stop-timeout": "Agent stop not confirmed",
  "start-failed": "Stopped, not relaunched",
  "start-unconfirmed": "Relaunch not confirmed",
} as const satisfies Readonly<Record<AgentRestartOutcome, string>>;

function failureWords(errorCode: RestartRecord["errorCode"]): string {
  switch (errorCode) {
    case "no-lease":
    case "already-owned":
      return "Input held elsewhere";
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

/** A row whose key is named, or cannot be read, never gets a resume-by-hand line. */
function onPaidKey(subject: Readonly<{ paidKey?: string | undefined; paidRecord?: AgentRow["paidRecord"] }> | undefined): boolean {
  return subject?.paidKey !== undefined || subject?.paidRecord !== undefined;
}

/** The agent a switch names: its launch and its session, which picks the lease. */
export interface RestartSubject {
  readonly machine: string;
  readonly id: string;
  readonly occurrenceId?: string | undefined;
  readonly sessionId: string | null;
  readonly agentKind?: SupportedAgentKind | undefined;
  readonly name: string;
  readonly paidKey: string | undefined;
  readonly paidRecord: AgentRow["paidRecord"];
  readonly agentSwitch: AgentRow["agentSwitch"];
  readonly away: AgentRow["away"];
  /** The mode the row is marked with. */
  readonly bypass: boolean;
}

/** What a switch needs from a fleet row. The paid fields are required keys, so no hand-off can leave one out. */
export function restartSubjectOf(row: AgentRow): RestartSubject {
  return { machine: row.machine, id: row.id, occurrenceId: row.occurrenceId, sessionId: row.sessionId, agentKind: row.agentKind,
    name: row.name, paidKey: row.paidKey, paidRecord: row.paidRecord, agentSwitch: row.agentSwitch, away: row.away,
    bypass: (row.livePermissionMode ?? row.permissionMode) === "bypass" };
}

export function beginSwitch(store: RestartStateStore, target: RestartTarget, permissionMode: AgentPermissionMode, subject: RestartSubject,
  lease: LeaseKey): void {
  store.begin(target, permissionMode, subject.agentKind, subject.name, lease, onPaidKey(subject));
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
      return record.cancelled === true ? "Switch cancelled" : "Not switched";
    case "restarted":
      return record.droppedFlags !== undefined && record.droppedFlags.length > 0 ? RESTART_OUTCOME_WORDS.restarted : null;
    case "refused":
      return record.outcome === undefined ? null : RESTART_OUTCOME_WORDS[record.outcome];
    case "failed":
      // A Claude refusal comes as one plain line of its own.
      return record.agentKind === "claude" && record.errorCode === "spawn-failed" && record.errorMessage !== undefined
        ? record.errorMessage : failureWords(record.errorCode);
  }
}

/** What the label's tooltip adds: a failure's message, dropped flags, or how to resume by hand. */
export function restartDetail(record: RestartRecord | undefined): string | undefined {
  if (record === undefined) {
    return undefined;
  }
  if (record.status === "restarted") {
    const dropped = record.droppedFlags ?? [];
    return dropped.length === 0 ? undefined : `Relaunched without: ${dropped.join(", ")}`;
  }
  if (record.status === "failed") {
    return record.errorMessage;
  }
  if (record.sessionId === undefined || record.status === "switching" || record.status === "ended") {
    return undefined;
  }
  if (record.paid === true && (record.outcome === "start-failed" || record.outcome === "start-unconfirmed" || record.outcome === "stop-timeout")) {
    return record.outcome === "start-failed" ? "Paid conversation: resume it in Cairn Web" : "If it is not running: resume it in Cairn Web";
  }
  // Only a Gemini switch can leave its agent for a person to start.
  const command = "agy --conversation";
  if (record.outcome === "start-failed") {
    const code = record.startCode === undefined ? "" : ` (${record.startCode})`;
    return `Resume by hand: ${command} ${record.sessionId}${code}`;
  }
  if (record.outcome === "start-unconfirmed" || record.outcome === "stop-timeout") {
    return `If it is not running: ${command} ${record.sessionId}`;
  }
  return `Session ${record.sessionId}`;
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

/** A Claude switch whose answer was lost with the connection. */
export function awaitsRow(record: RestartRecord): boolean {
  return record.status === "failed" && record.errorCode === "answer-lost" && record.agentKind === "claude";
}

export function restartInFlight(record: RestartRecord | undefined): boolean {
  return record?.status === "claiming" || record?.status === "sending";
}

export type RestartStateListener = () => void;

function recordKey(target: Pick<RestartTarget, "nodeId" | "agentId">): string {
  return `${target.nodeId}\u0000${target.agentId}`;
}

/**
 * One switch per agent at a time, keyed by machine and terminal, because the launch changes
 * under the switch while the terminal stays.
 */
export class RestartStateStore {
  private readonly records = new Map<string, RestartRecord>();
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
    paid?: boolean,
  ): boolean {
    const held = this.get(target);
    // A saved switch keeps the input the page gives back when it is done.
    if (restartInFlight(held) || held?.status === "switching") {
      return false;
    }
    this.set({ ...target, permissionMode, agentKind, agentName, status: "claiming",
      ...(lease === undefined ? {} : { lease }), ...(paid === true ? { paid } : {}) });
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
    if (message.type !== "agent.restart.result" && message.type !== "error") {
      return false;
    }
    const record = this.findSending(message.requestId);
    if (record === undefined) {
      return false;
    }
    if (message.type === "error") {
      this.set({ ...record, status: "failed", errorCode: message.code, errorMessage: message.message });
      return true;
    }
    this.set({
      ...record,
      status: message.outcome === "restarted" || message.outcome === "switching" ? message.outcome : "refused",
      outcome: message.outcome,
      ...(message.switchId === undefined ? {} : { switchId: message.switchId }),
      ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }),
      ...(message.startCode === undefined ? {} : { startCode: message.startCode }),
      ...(message.droppedFlags === undefined ? {} : { droppedFlags: message.droppedFlags }),
    });
    return true;
  }

  /**
   * The lease to claim back after a switch that worked, once the page lists the relaunch as a new
   * launch holding the session; before that, a grant for the departed session is dropped. Returns it
   * at most once per switch.
   */
  public takeLeaseToReclaim(
    target: Pick<RestartTarget, "nodeId" | "agentId">,
    listed: Readonly<{ occurrenceId: string | undefined; sessionId: string | null }>,
  ): Readonly<{ nodeId: string; sessionId: string }> | undefined {
    const record = this.get(target);
    if (
      record?.status !== "restarted" || record.leaseReclaimed === true || record.sessionId === undefined
      || listed.occurrenceId === undefined || listed.occurrenceId === record.occurrenceId
      || listed.sessionId !== record.sessionId
    ) {
      return undefined;
    }
    this.set({ ...record, leaseReclaimed: true });
    return { nodeId: record.nodeId, sessionId: record.sessionId };
  }

  /**
   * Judges a saved switch from its row once the switch is gone: done only where the same conversation is
   * back in the wanted mode. Returns the lease to claim back then, at most once. The launch is no sign:
   * a fast start can keep it.
   */
  public settleSwitch(
    target: Pick<RestartTarget, "nodeId" | "agentId">,
    row: Readonly<Pick<RestartSubject, "sessionId" | "agentSwitch" | "away" | "bypass">>,
  ): Readonly<{ nodeId: string; sessionId: string }> | undefined {
    let record = this.get(target);
    const saved = row.agentSwitch;
    // A lost connection drops the answer, so the row is all that tells how the switch went.
    if (record !== undefined && awaitsRow(record) && record.lease !== undefined) {
      const { sessionId } = record.lease;
      if (saved?.permissionMode === record.permissionMode) {
        record = { ...withoutError(record), status: "switching", sessionId, switchId: saved.id };
        this.set(record);
      } else if (saved === undefined && row.away !== true && row.sessionId === sessionId && row.bypass === (record.permissionMode === "bypass")) {
        this.set({ ...withoutError(record), status: "restarted", sessionId, leaseReclaimed: true });
        return { nodeId: record.nodeId, sessionId };
      }
    }
    if (record?.status !== "switching" || record.sessionId === undefined) {
      return undefined;
    }
    const mine = saved !== undefined && saved.id === record.switchId;
    if ((mine && saved.state !== "closed") || row.away === true || row.sessionId === null) {
      return undefined;
    }
    // A cancelled switch ended nothing, so the input of the same conversation goes back too.
    if (mine && saved.reason === "cancelled" && row.sessionId === record.sessionId) {
      this.set({ ...record, status: "ended", cancelled: true, leaseReclaimed: true });
      return { nodeId: record.nodeId, sessionId: record.sessionId };
    }
    if (mine || row.sessionId !== record.sessionId || row.bypass !== (record.permissionMode === "bypass")) {
      this.set({ ...record, status: "ended" });
      return undefined;
    }
    this.set({ ...record, status: "restarted", leaseReclaimed: true });
    return { nodeId: record.nodeId, sessionId: record.sessionId };
  }

  public clear(target: Pick<RestartTarget, "nodeId" | "agentId">): void {
    if (this.records.delete(recordKey(target))) {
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

  private findSending(requestId: string | undefined): RestartRecord | undefined {
    for (const record of this.records.values()) {
      if (record.status === "sending" && record.requestId === requestId) {
        return record;
      }
    }
    return undefined;
  }

  private set(record: RestartRecord): void {
    this.records.set(recordKey(record), record);
    this.publish();
  }

  private publish(): void {
    this.listed = [...this.records.values()];
    for (const listener of this.listeners) {
      listener();
    }
  }
}
