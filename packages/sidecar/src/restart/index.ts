import type { FailedSwitch } from "./failed-asks.ts";
import { randomUUID } from "node:crypto";

import {
  RESUME_SESSION_ID_PATTERN,
  type AgentPermissionMode,
  type AgentRestartMessage,
  type AgentRestartOutcome,
  type AgentRestartResultMessage,
  type ErrorMessage,
  type ServerMessage,
} from "@cairn/contract";
import { AGENT_SWITCH_REFUSALS } from "@cairn/contract/fleet";
import type { AgentPaidModelReadActionPayload, AgentPaidModelReadResult, AgentStartActionPayload, AgentStartActionResult, GeminiConversationRoute, ManagedRoute, RawAgentSnapshot, ConversationCheck } from "@cairn/contract/fleet";
import { parentPlacement, placementField, rolePlacement, rowIdentity, type IdentityRead, type StoredRoleRead } from "../start-placement.ts";

import {
  geminiTaskStripShowing, recognizeEmptyPrompt,
  recognizeGeminiDraft, recognizeGeminiIdleDraft, recognizeGeminiWorkingEmptyPrompt, recognizeTurnInProgress,
} from "../answer/index.ts";
import { monotonicNowMs } from "@cairn/herdr-client";
import type { AuthorityCaller } from "../connector-uplink/machine-authority.ts";
import { agentKindForSnapshot, usableSessionId } from "../feed/index.ts";
import type {
  AgentLaunchRecord,
  FeedSubscription,
  KillTargetRecord,
  RawRecordObserver,
  RosterCompleteListener,
} from "../feed/index.ts";
import type { InputOrigin } from "../input/index.ts";
import type { LeaseRegistry } from "../lease/index.ts";
import { PAID_RECORD_REFUSALS } from "./paid-record.ts";
import type { RestartCaller, RestartScreenRead, RestartStep, RestartTimer } from "./port.ts";
import { runSavedSwitch, type SavedSwitchDependencies, type SavedSwitchOutcome, type SavedSwitchPort } from "./saved-switch.ts";
import { differentProcess, sameProcess, type RestartPhase, type RestartAdmission, type RestartEffect, type RestartProcess } from "./holds.ts";

/** The prompt a working agent gets before it is stopped. */
export const WRAP_UP_PROMPT = "Cairn is restarting you to change your permission mode. Finish your current step, then stop and wait.";

export type { RestartCaller, RestartScreenRead, RestartStep, RestartTimer };

export type RestartableKind = "claude" | "gemini";
type ObservedRestartProcess = RestartProcess & Readonly<{
  permissionMode?: AgentPermissionMode;
  conversation?: GeminiConversationRoute;
}>;

const EXIT_COMMAND = "/exit";
const GEMINI_GATEWAY_REFUSAL = "Gemini gateway cannot switch permissions";
const RELAUNCH_ATTEMPTS = 3;
/** A relaunch is repeated only while this much of the start wait is left to resume in. */
export const RELAUNCH_REPEAT_MIN_MS = 20_000;
export const RESTART_OPERATOR_REQUIRED = "operator-session-required";

/** Whether the machine holds the conversation for the folder; unknown when its list cannot say. */
export type ConversationHeld = ConversationCheck | "unknown";

const CONVERSATION_REFUSALS = {
  "not-held": "no-conversation",
  unreadable: "conversation-unreadable",
  "saved-twice": "conversation-saved-twice",
  "profile-unverified": "profile-pinned",
} as const satisfies Readonly<Record<Exclude<ConversationCheck, "held">, AgentRestartOutcome>>;

/** What is left of the start wait, and the least of it a start may still be sent with. */
export type RestartStartLimits = Readonly<{ leftMs: number; minimumMs: number }>;

/** The machine writes and reads a switch makes, each bounded by the port's own call deadline. */
export interface RestartPort {
  readScreen(nodeId: string, paneId: string): Promise<RestartScreenRead>;
  holdsConversation(nodeId: string, kind: RestartableKind, workingDirectory: string, sessionId: string): Promise<ConversationHeld>;
  readPaidModel?(nodeId: string, payload: AgentPaidModelReadActionPayload): Promise<AgentPaidModelReadResult>;
  readProcess?(nodeId: string, paneId: string, kind: RestartableKind, conversationId?: string): Promise<ObservedRestartProcess | undefined>;
  processExited?(nodeId: string, process: RestartProcess): Promise<boolean>;
  /** The machine's Herdr run and a lone shell in the pane; without both, no relaunch is repeated. */
  herdrRun?(nodeId: string): number | undefined;
  paneEmpty?(nodeId: string, paneId: string): Promise<boolean>;
  submitPrompt(nodeId: string, caller: RestartCaller, paneId: string, text: string, effect?: RestartEffect): Promise<RestartStep>;
  sendKeys(nodeId: string, caller: RestartCaller, paneId: string, keys: readonly string[], effect?: RestartEffect): Promise<RestartStep>;
  sendText(nodeId: string, caller: RestartCaller, paneId: string, text: string, effect?: RestartEffect): Promise<RestartStep>;
  start(nodeId: string, caller: RestartCaller, payload: AgentStartActionPayload, effect?: RestartEffect,
    beforeDispatch?: () => void, onSent?: () => void, limits?: RestartStartLimits): Promise<RestartStep>;
}

export interface RestartFeedView {
  lookupKillTarget(nodeId: string, agentId: string): KillTargetRecord | undefined;
  observeRawRecords(nodeId: string, observer: RawRecordObserver): FeedSubscription;
  onRosterComplete(listener: RosterCompleteListener): FeedSubscription;
  onAuthoritativeList: SavedSwitchDependencies["feed"]["onAuthoritativeList"];
  /** Whether an open saved switch holds this pane. */
  switchHolds?(nodeId: string, paneId: string): boolean;
}

/**
 * Runs an operation in turn with every input frame for that agent, by session and by occurrence.
 * An agent with no session is ordered by its occurrence alone.
 */
export type AgentInputOrder = <Result>(
  nodeId: string,
  sessionId: string | undefined,
  occurrenceId: string,
  operation: () => Promise<Result>,
) => Promise<Result>;

export type RestartHandlerOptions = Readonly<{
  admitRestart?: (nodeId: string, target: Readonly<{ paneId: string; sessionId: string }>, caller: AuthorityCaller) => RestartAdmission | undefined;
  feed: RestartFeedView;
  onDiagnostic?: (error: unknown) => void;
  onStartFailed?: (failed: FailedSwitch) => void;
  /** The role stored for the restarted agent, under its Cairn ref or its session ref. */
  storedRoleFor?: (nodeId: string, kind: string, sessionId: string, identity: IdentityRead) => StoredRoleRead;
  port: RestartPort;
  /** Carries a Claude agent's saved switch. */
  switchPort: SavedSwitchPort;
  /** The gateway route a gateway machine's agent has to come back on; undefined on its own login. */
  expectedRouteFor?: (nodeId: string) => ManagedRoute | undefined;
  leases: Pick<LeaseRegistry, "authorizeSessionMutation">;
  isConnectedFor: (nodeId: string) => boolean;
  resumeFor: (nodeId: string) => boolean;
  bypassFor: (nodeId: string) => "allowed" | "not-allowed" | undefined;
  accountRefusalFor: (nodeId: string, kind: string) => string | undefined;
  /** Asked before the stop, so an agent is never stopped for a start that would be refused. */
  gatewayStartRefusal?: (nodeId: string, kind: string, paid: boolean) => string | undefined;
  /** Why a relaunch on that paid key is refused; without it, every paid switch is. */
  paidKeyRefusalFor?: (nodeId: string, name: string) => Promise<string | undefined>;
  holdManagedRestart?: (nodeId: string, occurrenceId: string) => (() => void) | undefined;
  launchRecordFor?: (nodeId: string, terminalId: string, agentIdentity: string | null | undefined) => AgentLaunchRecord | undefined;
  requireLaunchSlot?: (nodeId: string) => void;
  trackLaunch?: (nodeId: string, payload: AgentStartActionPayload, terminalId: string, priorOccurrence: string) =>
    ((confirmedIdentity: string | null | undefined, launched?: AgentStartActionResult, refused?: boolean) => void) | undefined;
  /** How long a working agent has to finish its step before the switch gives up, stopping nothing. */
  wrapUpWaitMs: number;
  stopWaitMs: number;
  startWaitMs: number;
  schedule?: RestartTimer;
  /** The clock the start wait is measured on, in milliseconds. */
  now?: () => number;
  mintAgentId?: () => string;
  /** Keeps terminal input from landing between an empty-box read and the write that follows it. */
  inAgentOrder?: AgentInputOrder;
}>;

type WatchEvent = "record" | "roster" | "expired";

/** One agent's feed records and roster ticks as a queue the sequence awaits, with one phase timer. */
class AgentWatch {
  readonly #events: WatchEvent[] = [];
  readonly #unsubscribe: readonly FeedSubscription[];
  #wake: (() => void) | undefined;
  #cancelTimer: (() => void) | undefined;
  public latest: RawAgentSnapshot | undefined;

  public constructor(feed: RestartFeedView, nodeId: string, matches: (snapshot: RawAgentSnapshot) => boolean) {
    this.#unsubscribe = [
      feed.observeRawRecords(nodeId, ({ record }) => {
        if (matches(record)) {
          this.latest = record;
          this.#push("record");
        }
      }),
      feed.onRosterComplete((rosterNodeId) => {
        if (rosterNodeId === nodeId) {
          this.#push("roster");
        }
      }),
    ];
  }

  public arm(schedule: RestartTimer, delayMs: number): void {
    this.#cancelTimer?.();
    this.#events.length = 0;
    this.#cancelTimer = schedule(() => this.#push("expired"), delayMs);
  }

  public async next(): Promise<WatchEvent> {
    const queued = this.#events.shift();
    if (queued !== undefined) {
      return queued;
    }
    await new Promise<void>((resolve) => {
      this.#wake = resolve;
    });
    return this.#events.shift() ?? "expired";
  }

  public get expired(): boolean {
    return this.#events.includes("expired");
  }

  public coalesceGeminiEvent(event: WatchEvent): WatchEvent {
    const current = event === "expired" || this.expired ? "expired"
      : this.#events.includes("roster") ? "roster" : event;
    this.#events.length = 0;
    return current;
  }

  public discardGeminiBacklog(): void {
    const expired = this.expired;
    this.#events.length = 0;
    if (expired) this.#events.push("expired");
  }

  public close(): void {
    this.#cancelTimer?.();
    for (const unsubscribe of this.#unsubscribe) {
      unsubscribe();
    }
  }

  #push(event: WatchEvent): void {
    this.#events.push(event);
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }
}

type Switch = Readonly<{
  message: AgentRestartMessage;
  caller: RestartCaller;
  record: KillTargetRecord;
  snapshot: RawAgentSnapshot;
  kind: RestartableKind;
  sessionId: string;
  workingDirectory: string;
  name: string;
  /** Read before the stop: the feed forgets a launch record once its agent leaves. */
  launch: AgentLaunchRecord | undefined;
}>;

/** How far a switch got: once Enter is sent, its reply is all that is left to name the session. */
type Progress = { enterSent: boolean; stopSeen: boolean; relaunchSent: boolean };

type PhaseEnd =
  | Readonly<{ kind: "continue" }>
  | Readonly<{ kind: "reply"; reply: ServerMessage }>;

const CONTINUE: PhaseEnd = { kind: "continue" };

type WrapUpProgress = { wrapUpSent: boolean; backgroundSeen: boolean; restingRosters: number; escapedAt: number | undefined };
type GeminiWrapUpProgress = WrapUpProgress & { screenWorkingSeen: boolean; failedReads: number; failedThisRoster: boolean };

const DEFER = { kind: "defer" } as const;

function errorMessage(requestId: string, code: ErrorMessage["code"], message: string): ErrorMessage {
  return { type: "error", requestId, code, message };
}

// A background shell outlives the turn, and /exit would ask to stop it, so it is still work.
function isResting(snapshot: RawAgentSnapshot): boolean {
  return (snapshot.agent_status === "idle" || snapshot.agent_status === "done") && snapshot.claude_session_status !== "shell";
}

function geminiWrapUpScreen(text: string, latest: RawAgentSnapshot): "working" | "background" | "idle" | "draft" | "unknown" {
  if (recognizeTurnInProgress(text, "gemini")) return recognizeGeminiWorkingEmptyPrompt(text) ? "working" : "draft";
  if (geminiTaskStripShowing(text)) return "background";
  if (!isResting(latest)) return "unknown";
  if (recognizeEmptyPrompt(text, "gemini")) return "idle";
  return recognizeGeminiIdleDraft(text) ? "draft" : "unknown";
}

function currentMode(snapshot: RawAgentSnapshot): AgentPermissionMode {
  return (snapshot.live_permission_mode ?? snapshot.permission_mode) === "bypass" ? "bypass" : "default";
}

function restartableKind(snapshot: RawAgentSnapshot): RestartableKind | undefined {
  const kind = agentKindForSnapshot(snapshot);
  return kind === "claude" || kind === "gemini" ? kind : undefined;
}

/**
 * Switches an agent between default and bypass permissions (CAI-2354). A Claude switch is saved on
 * the agent's own machine, which ends the process and starts it again (CAI-7062). A Gemini agent is
 * asked to wrap up, stopped at an empty input box and resumed here until CAI-7068.
 *
 * Who may switch: with Access configured, only a signed-in operator. Without Access the token is
 * the operator's credential, and a token holder can already start a bypass agent with agent.start,
 * so the control there is the machine's allowBypass, which a switch into bypass honors as well.
 */
export class AgentRestartHandler {
  readonly #options: RestartHandlerOptions;
  readonly #schedule: RestartTimer;
  readonly #mintAgentId: () => string;
  readonly #inAgentOrder: AgentInputOrder;
  readonly #inFlight = new Set<string>();

  public constructor(options: RestartHandlerOptions) {
    for (const [field, value] of [
      ["wrapUpWaitMs", options.wrapUpWaitMs],
      ["stopWaitMs", options.stopWaitMs],
      ["startWaitMs", options.startWaitMs],
    ] as const) {
      if (!Number.isInteger(value) || value <= 0) {
        throw new RangeError(`${field} must be a positive integer`);
      }
    }
    this.#options = options;
    this.#schedule = options.schedule ?? ((callback, delayMs) => {
      const handle = setTimeout(callback, delayMs);
      return () => clearTimeout(handle);
    });
    this.#mintAgentId = options.mintAgentId ?? randomUUID;
    this.#inAgentOrder = options.inAgentOrder ?? (async (_nodeId, _sessionId, _occurrenceId, operation) => await operation());
  }

  public async handle(message: AgentRestartMessage, ownerId: string, origin: InputOrigin, operatorCurrent: () => boolean,
    liveOperator: () => boolean = () => false): Promise<ServerMessage> {
    if (origin !== "operator") return this.#operatorRequired(message);
    // Money is the operator's: a paid row needs the live one on every host, where an ordinary row may need less.
    const paidRow = this.#snapshotOf(message.nodeId, message.agentId)?.paid_key !== undefined;
    const prepared = this.#prepare(message, ownerId, paidRow ? () => operatorCurrent() && liveOperator() : operatorCurrent);
    if (prepared.kind === "reply") {
      return prepared.reply;
    }
    const flightKey = `${message.nodeId}\u0000${message.agentId}`;
    if (this.#inFlight.has(flightKey)) {
      return this.#result(message, "in-progress");
    }
    const { target } = prepared;
    const admitted = this.#admit(target);
    if (admitted === "refused") return this.#unavailable(message);
    const { admission } = admitted;
    this.#inFlight.add(flightKey);
    try {
      // The exact row, before anything is stopped. The connector's record keeps the relaunch paid.
      if (target.snapshot.paid_record !== undefined) return this.#unavailable(message, PAID_RECORD_REFUSALS[target.snapshot.paid_record]);
      const refusal = await this.#paidRowRefusal(target);
      if (refusal !== undefined) return this.#unavailable(message, refusal);
      return await this.#switch(target, admission);
    } catch (error) {
      this.#options.onDiagnostic?.(error);
      return errorMessage(message.requestId, "internal", "Restart evidence unavailable");
    } finally {
      this.#inFlight.delete(flightKey);
      admission?.finish();
    }
  }

  /** A move of the machine refuses a switch before anything is saved or typed. */
  #admit({ message, record, sessionId, caller }: Switch): Readonly<{ admission: RestartAdmission | undefined }> | "refused" {
    if (this.#options.admitRestart === undefined) return { admission: undefined };
    try {
      const admission = this.#options.admitRestart(message.nodeId, { paneId: record.paneId, sessionId }, caller);
      return admission === undefined ? "refused" : { admission };
    } catch (error: unknown) {
      this.#options.onDiagnostic?.(new Error("Source admission failed", { cause: error }));
      return "refused";
    }
  }

  async #paidRowRefusal({ message, snapshot }: Switch): Promise<string | undefined> {
    return snapshot.paid_key === undefined ? undefined : await this.#paidKeyRefusal(message.nodeId, snapshot.paid_key);
  }

  async #paidKeyRefusal(nodeId: string, name: string): Promise<string | undefined> {
    return this.#options.paidKeyRefusalFor === undefined ? "Paid keys could not be read. Try again."
      : await this.#options.paidKeyRefusalFor(nodeId, name);
  }

  // A paid conversation needs its key, which is asked for before the stop, and no subscription.
  #routeRefusal(nodeId: string, snapshot: RawAgentSnapshot, kind: RestartableKind): string | undefined {
    const paid = snapshot.paid_key !== undefined || snapshot.paid_record !== undefined;
    // A gateway conversation needs no sign-in of the machine's own.
    return paid || snapshot.gemini_route === "gateway" ? undefined : this.#options.accountRefusalFor(nodeId, kind);
  }

  #prepare(message: AgentRestartMessage, ownerId: string, operatorCurrent: () => boolean): Readonly<{ kind: "ready"; target: Switch }> | Extract<PhaseEnd, { kind: "reply" }> {
    const reply = (response: ServerMessage): Extract<PhaseEnd, { kind: "reply" }> => ({ kind: "reply", reply: response });
    const record = this.#options.feed.lookupKillTarget(message.nodeId, message.agentId);
    const snapshot = this.#snapshotOf(message.nodeId, message.agentId);
    if (record === undefined || snapshot === undefined || record.occurrenceId !== message.occurrenceId) {
      return reply(errorMessage(message.requestId, "target-not-found",
        `Occurrence ${message.occurrenceId} of agent ${message.agentId} is not on node ${message.nodeId}`));
    }
    const sessionId = record.sessionId;
    if (sessionId === undefined) {
      return reply(this.#result(message, "no-conversation"));
    }
    const leaseKey = { nodeId: message.nodeId, sessionId };
    const authorization = this.#options.leases.authorizeSessionMutation(leaseKey, ownerId, message.epoch);
    if (!authorization.ok) {
      return reply(errorMessage(message.requestId, authorization.reason,
        `Owner ${ownerId} does not hold the input lease for agent ${message.agentId} at epoch ${String(message.epoch)}`));
    }
    if (!this.#options.isConnectedFor(message.nodeId)) {
      return reply(errorMessage(message.requestId, "machine-not-connected", `Node ${message.nodeId} is not connected`));
    }
    const kind = restartableKind(snapshot);
    const workingDirectory = snapshot.cwd ?? undefined;
    const name = snapshot.name ?? undefined;
    if (kind === undefined || workingDirectory === undefined || !this.#options.resumeFor(message.nodeId)) {
      return reply(this.#result(message, "unsupported"));
    }
    if (name === undefined || name.trim().length === 0) {
      return reply(this.#result(message, "no-name"));
    }
    if (!RESUME_SESSION_ID_PATTERN.test(sessionId)) {
      return reply(this.#result(message, "no-conversation"));
    }
    if (kind === "claude" && currentMode(snapshot) === message.permissionMode) {
      return reply(this.#result(message, "same-mode"));
    }
    if (kind === "claude" && snapshot.observed_launch === undefined) {
      return reply(this.#result(message, "not-read-yet"));
    }
    if (kind === "claude" && snapshot.observed_launch?.profilePinned === true) {
      return reply(this.#result(message, "profile-pinned"));
    }
    if (kind === "claude" && snapshot.observed_launch?.homeFolder === true) {
      return reply(this.#result(message, "home-folder"));
    }
    if (message.permissionMode === "bypass" && this.#options.bypassFor(message.nodeId) !== "allowed") {
      return reply(this.#result(message, "bypass-not-allowed"));
    }
    const paid = snapshot.paid_key !== undefined || snapshot.paid_record !== undefined;
    const routeRefusal = this.#options.gatewayStartRefusal?.(message.nodeId, kind, paid) ?? this.#routeRefusal(message.nodeId, snapshot, kind);
    if (routeRefusal !== undefined) return reply(this.#unavailable(message, routeRefusal));
    return {
      kind: "ready",
      target: {
        message,
        caller: { sessionKey: leaseKey, ownerId, epoch: message.epoch, operatorCurrent },
        record,
        snapshot,
        kind,
        sessionId,
        workingDirectory,
        name,
        launch: this.#options.launchRecordFor?.(message.nodeId, snapshot.terminal_id, snapshot.cairn_agent_id),
      },
    };
  }

  /** The last check of the conversation, then the saved switch carries it from here. */
  async #switch(target: Switch, admission: RestartAdmission | undefined): Promise<ServerMessage> {
    const { message, caller } = target;
    const refused = await this.#conversationRefusal(target);
    if (refused !== undefined) return refused;
    if (target.kind === "gemini") {
      const process = await this.#options.port.readProcess?.(message.nodeId, target.record.paneId, target.kind, target.sessionId);
      if (process?.permissionMode === undefined) return this.#unavailable(message);
      if (process.permissionMode === message.permissionMode) return this.#result(message, "same-mode");
    }
    // Asked before the save: a paid row without its live operator saves nothing.
    if (caller.operatorCurrent?.() === false) return this.#operatorRequired(message);
    if (admission?.canWrite() === false) return this.#unavailable(message);
    this.#options.requireLaunchSlot?.(message.nodeId);
    // A request ID starts over when the page reloads, and a known switch ID is answered with the old switch.
    const switchId = randomUUID();
    // The machine names a Gemini conversation's route from its own record.
    const expectedRoute = target.kind === "claude" ? this.#options.expectedRouteFor?.(message.nodeId) : undefined;
    const outcome = await runSavedSwitch({ kind: target.kind, switchId, nodeId: message.nodeId, agentId: message.agentId,
      occurrenceId: message.occurrenceId, permissionMode: message.permissionMode, caller,
      ...(expectedRoute === undefined ? {} : { expectedRoute }) }, {
      feed: this.#options.feed,
      port: this.#options.switchPort,
      paidKeyRefusalFor: async (nodeId, name) => await this.#paidKeyRefusal(nodeId, name),
      startRefusal: (nodeId, paid) => this.#options.gatewayStartRefusal?.(nodeId, target.kind, paid),
      inAgentOrder: this.#inAgentOrder,
      schedule: this.#schedule,
      wrapUpWaitMs: this.#options.wrapUpWaitMs,
      onDiagnostic: (text, error) => this.#options.onDiagnostic?.(error === undefined ? text : new Error(text, { cause: error })),
      ...(admission === undefined ? {} : { canWrite: () => admission.canWrite() }),
    });
    return this.#switchReply(target, switchId, outcome);
  }

  #switchReply({ message, sessionId }: Switch, switchId: string, outcome: SavedSwitchOutcome): ServerMessage {
    const answer = switchAnswer(outcome);
    switch (answer.kind) {
      case "saved": return { ...this.#result(message, "switching", { sessionId }), switchId };
      case "unsent-text":
      case "wrap-up-timeout": return this.#result(message, answer.kind);
      case "operator-required": return this.#operatorRequired(message);
      case "gone": return this.#gone(message);
      case "unavailable": return this.#unavailable(message, answer.words);
    }
  }

  async #conversationRefusal({ message, kind, workingDirectory, sessionId }: Switch): Promise<ServerMessage | undefined> {
    const held = await this.#options.port.holdsConversation(message.nodeId, kind, workingDirectory, sessionId);
    return held === "held" || held === "unknown" ? undefined : this.#result(message, CONVERSATION_REFUSALS[held]);
  }

  #operatorRequired(message: AgentRestartMessage): ErrorMessage {
    return errorMessage(message.requestId, RESTART_OPERATOR_REQUIRED,
      "Only the operator's own session can switch an agent's permissions");
  }

  #unavailable(message: AgentRestartMessage, reason = "Source admission unavailable"): ErrorMessage {
    return errorMessage(message.requestId, "spawn-failed", reason);
  }

  #inOrder<Result>(target: Switch, operation: () => Promise<Result>): Promise<Result> {
    return this.#inAgentOrder(target.message.nodeId, target.sessionId, target.message.occurrenceId, operation);
  }

  #stillTheAgent(target: Switch): RawAgentSnapshot | undefined {
    const record = this.#options.feed.lookupKillTarget(target.message.nodeId, target.message.agentId);
    if (record?.sessionId !== target.sessionId || record.occurrenceId !== target.record.occurrenceId) {
      return undefined;
    }
    return this.#snapshotOf(target.message.nodeId, target.message.agentId);
  }

  #snapshotOf(nodeId: string, agentId: string): RawAgentSnapshot | undefined {
    let found: RawAgentSnapshot | undefined;
    // Delivers the retained records synchronously, so the subscription ends before this returns.
    this.#options.feed.observeRawRecords(nodeId, ({ record }) => {
      if (record.terminal_id === agentId) {
        found = record;
      }
    })();
    return found;
  }

  #gone(message: AgentRestartMessage): ErrorMessage {
    return errorMessage(message.requestId, "target-not-found", `Agent ${message.agentId} left before it was stopped`);
  }

  #result(
    message: AgentRestartMessage,
    outcome: AgentRestartOutcome,
    extra: Readonly<{ sessionId?: string; startCode?: string; droppedFlags?: readonly string[] }> = {},
  ): AgentRestartResultMessage {
    return {
      type: "agent.restart.result",
      requestId: message.requestId,
      nodeId: message.nodeId,
      agentId: message.agentId,
      occurrenceId: message.occurrenceId,
      permissionMode: message.permissionMode,
      outcome,
      ...(extra.sessionId === undefined ? {} : { sessionId: extra.sessionId }),
      ...(extra.startCode === undefined ? {} : { startCode: extra.startCode }),
      ...(extra.droppedFlags === undefined ? {} : { droppedFlags: [...extra.droppedFlags] }),
    };
  }
}

export type SwitchAnswer =
  | Readonly<{ kind: "saved" | "unsent-text" | "wrap-up-timeout" | "operator-required" | "gone" }>
  | Readonly<{ kind: "unavailable"; words: string }>;

/** What the run came to, as the page is told: the saved switch's row carries the rest. */
export function switchAnswer(outcome: SavedSwitchOutcome): SwitchAnswer {
  if (outcome.kind === "end-requested") return { kind: "saved" };
  switch (outcome.reason) {
    // The machine may have ended it, or the agent left first: only the saved switch can tell.
    case "left":
    case "end-unconfirmed": return { kind: "saved" };
    case "unsent-text":
    case "wrap-up-timeout":
    case "operator-required":
    case "gone": return { kind: outcome.reason };
    default: return { kind: "unavailable", words: switchStopWords(outcome.reason, outcome.detail) };
  }
}

/** Why a saved switch stopped, in one plain line. */
function switchStopWords(reason: Extract<SavedSwitchOutcome, { kind: "stopped" }>["reason"], detail: string | undefined): string {
  // Only a process really replaced gets these words; an unread one keeps the machine's own.
  if (detail === AGENT_SWITCH_REFUSALS.processChanged) return "The agent restarted meanwhile. Try again.";
  switch (reason) {
    case "start-refused": return detail ?? "The agent could not be started again";
    case "connection-lost": return "Machine disconnected";
    case "not-saved": return detail ?? "Switch not saved";
    case "screen-unread": return "Input box unreadable";
    case "question": return "A question is waiting";
    case "write-failed": return "Could not message the agent";
    case "paid-key": return detail ?? "Paid key unavailable";
    case "end-refused": return detail ?? AGENT_SWITCH_REFUSALS.endFailed;
    case "switch-closed": return "Switch cancelled";
    case "held": return "Source held for move";
    default: return "Switch failed";
  }
}
