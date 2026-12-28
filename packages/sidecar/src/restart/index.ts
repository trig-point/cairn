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
    const progress: Progress = { enterSent: false, stopSeen: false, relaunchSent: false };
    try {
      if (target.kind === "gemini" && this.#options.feed.switchHolds?.(message.nodeId, target.record.paneId) === true) {
        return this.#unavailable(message, AGENT_SWITCH_REFUSALS.open);
      }
      // The exact row, before anything is stopped. The connector's record keeps the relaunch paid.
      if (target.snapshot.paid_record !== undefined) return this.#unavailable(message, PAID_RECORD_REFUSALS[target.snapshot.paid_record]);
      const refusal = await this.#paidRowRefusal(target);
      if (refusal !== undefined) return this.#unavailable(message, refusal);
      if (target.kind === "claude") return await this.#switch(target, admission);
      return this.#noteStartFailure(target, await this.#run(target, admission, progress));
    } catch (error) {
      this.#options.onDiagnostic?.(error);
      return this.#noteStartFailure(target, this.#interrupted(target, progress));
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

  #noteStartFailure({ message, record, snapshot, sessionId, workingDirectory, name, kind }: Switch, reply: ServerMessage): ServerMessage {
    if (reply.type === "agent.restart.result" && reply.outcome === "start-failed") {
      this.#options.onStartFailed?.({ nodeId: message.nodeId, paneId: record.paneId, terminalId: message.agentId,
        occurrenceId: message.occurrenceId, cwd: workingDirectory, name, kind, sessionId,
        permissionMode: message.permissionMode, reason: reply.startCode ?? "unknown",
        ...(snapshot.paid_key === undefined ? {} : { paid: true as const }) });
    }
    return reply;
  }

  #interrupted({ message, sessionId }: Switch, progress: Progress): ServerMessage {
    // A sent relaunch may be running, whatever failed afterwards.
    if (progress.relaunchSent) return this.#result(message, "start-unconfirmed", { sessionId });
    if (progress.stopSeen) return this.#result(message, "start-failed", { sessionId, startCode: "internal" });
    if (progress.enterSent) return this.#result(message, "stop-timeout", { sessionId });
    return errorMessage(message.requestId, "internal", "Restart evidence unavailable");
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
    if (snapshot.gemini_route === "gateway") return GEMINI_GATEWAY_REFUSAL;
    const paid = snapshot.paid_key !== undefined || snapshot.paid_record !== undefined;
    return paid ? undefined : this.#options.accountRefusalFor(nodeId, kind);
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
    // Asked before the save: a paid row without its live operator saves nothing.
    if (caller.operatorCurrent?.() === false) return this.#operatorRequired(message);
    if (admission?.canWrite() === false) return this.#unavailable(message);
    this.#options.requireLaunchSlot?.(message.nodeId);
    // A request ID starts over when the page reloads, and a known switch ID is answered with the old switch.
    const switchId = randomUUID();
    const expectedRoute = this.#options.expectedRouteFor?.(message.nodeId);
    const outcome = await runSavedSwitch({ switchId, nodeId: message.nodeId, agentId: message.agentId,
      occurrenceId: message.occurrenceId, permissionMode: message.permissionMode, caller,
      ...(expectedRoute === undefined ? {} : { expectedRoute }) }, {
      feed: this.#options.feed,
      port: this.#options.switchPort,
      paidKeyRefusalFor: async (nodeId, name) => await this.#paidKeyRefusal(nodeId, name),
      startRefusal: (nodeId, paid) => this.#options.gatewayStartRefusal?.(nodeId, "claude", paid),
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

  async #run(target: Switch, admission: RestartAdmission | undefined, progress: Progress): Promise<ServerMessage> {
    const { message, sessionId } = target;
    const refused = await this.#conversationRefusal(target);
    if (refused !== undefined) return refused;
    if (admission?.canWrite() === false) return this.#unavailable(message);
    const watch = new AgentWatch(this.#options.feed, message.nodeId, (snapshot) => snapshot.terminal_id === message.agentId);
    let releaseHold: (() => void) | undefined;
    let prior: RestartProcess | undefined;
    try {
      try {
        this.#options.requireLaunchSlot?.(message.nodeId);
        const process = await this.#options.port.readProcess?.(message.nodeId, target.record.paneId, target.kind, sessionId);
        if (process === undefined || admission?.canWrite() === false || this.#stillTheAgent(target) === undefined
          || process.permissionMode === undefined) {
          return this.#unavailable(message);
        }
        const loginRefusal = geminiLoginRefusal(process.conversation);
        if (loginRefusal !== undefined) return this.#unavailable(message, loginRefusal);
        if (process.permissionMode === message.permissionMode) {
          return this.#result(message, "same-mode");
        }
        prior = process;
        const wrapped = await this.#wrapUp(target, watch, admission);
        if (wrapped.kind === "reply") {
          return wrapped.reply;
        }
        if (admission !== undefined) {
          prior ??= await this.#options.port.readProcess?.(message.nodeId, target.record.paneId, target.kind);
          if (prior === undefined || !admission.canWrite() || this.#stillTheAgent(target) === undefined) {
            return this.#unavailable(message);
          }
        }
        // Asked again after the wrap-up: a row removed meanwhile would stop an agent that cannot come back.
        const removed = await this.#paidRowRefusal(target);
        if (removed !== undefined) return this.#unavailable(message, removed);
        // A move can open during the wrap-up, and this agent could not be started again.
        const moving = this.#options.gatewayStartRefusal?.(message.nodeId, target.kind, target.snapshot.paid_key !== undefined);
        if (moving !== undefined) return this.#unavailable(message, moving);
        releaseHold = this.#options.holdManagedRestart?.(message.nodeId, message.occurrenceId);
        const stopped = await this.#stop(target, watch, admission, prior, progress);
        if (stopped.kind === "reply") return stopped.reply;
      } finally {
        watch.close();
      }
      return await this.#relaunch(target, admission, prior, progress);
    } finally {
      releaseHold?.();
    }
  }

  /**
   * Waits for a resting agent. A working one is asked once to wrap up; a blocked one gets one
   * Escape per question, which declines it. After a wrap-up or background work the agent must rest
   * across two rosters, read from its screen.
   */
  async #wrapUp(target: Switch, watch: AgentWatch, admission: RestartAdmission | undefined): Promise<PhaseEnd> {
    watch.arm(this.#schedule, this.#options.wrapUpWaitMs);
    const progress: WrapUpProgress = { wrapUpSent: false, backgroundSeen: false, restingRosters: 0, escapedAt: undefined };
    return await this.#wrapUpGemini(target, watch, admission, progress);
  }

  async #wrapUpGemini(target: Switch, watch: AgentWatch, admission: RestartAdmission | undefined,
    baseProgress: WrapUpProgress): Promise<PhaseEnd> {
    const progress: GeminiWrapUpProgress = { ...baseProgress, screenWorkingSeen: false, failedReads: 0, failedThisRoster: false };
    let event: WatchEvent = "record";
    for (;;) {
      event = watch.coalesceGeminiEvent(event);
      if (event === "expired") return { kind: "reply", reply: this.#result(target.message, "wrap-up-timeout") };
      if (target.caller.operatorCurrent?.() === false) return { kind: "reply", reply: this.#operatorRequired(target.message) };
      if (this.#stillTheAgent(target) === undefined) return { kind: "reply", reply: this.#gone(target.message) };
      const step = await this.#geminiWrapUpTick(target, watch, admission, progress, event === "roster");
      if (step.kind !== "defer") return step;
      event = await watch.next();
    }
  }

  async #geminiWrapUpTick(target: Switch, watch: AgentWatch, admission: RestartAdmission | undefined,
    progress: GeminiWrapUpProgress, roster: boolean): Promise<PhaseEnd | typeof DEFER> {
    const { message, record } = target;
    if (roster) progress.failedThisRoster = false;
    const screen = await this.#options.port.readScreen(message.nodeId, record.paneId);
    watch.discardGeminiBacklog();
    if (watch.expired) return DEFER;
    const latest = this.#stillTheAgent(target);
    if (latest === undefined) return { kind: "reply", reply: this.#gone(message) };
    if (screen.kind === "failed") {
      progress.restingRosters = 0;
      progress.screenWorkingSeen = true;
      if (!progress.failedThisRoster) progress.failedReads += 1;
      progress.failedThisRoster = true;
      return progress.failedReads >= 3 ? this.#screenReadFailed(target, screen.reason) : DEFER;
    }
    progress.failedReads = 0;
    const state = geminiWrapUpScreen(screen.text, latest);
    if (state === "idle") {
      progress.restingRosters += roster ? 1 : 0;
      const waitedForWork = progress.wrapUpSent || progress.backgroundSeen || progress.screenWorkingSeen;
      return !waitedForWork || progress.restingRosters >= 2 ? CONTINUE : DEFER;
    }
    if (state === "draft") return { kind: "reply", reply: this.#result(message, "unsent-text") };
    progress.restingRosters = 0;
    if (state === "background") {
      progress.backgroundSeen = true;
      return DEFER;
    }
    progress.screenWorkingSeen = true;
    const nudged = await this.#nudge(target, latest, progress, admission, state === "working", watch);
    watch.discardGeminiBacklog();
    return nudged.kind === "reply" ? nudged : DEFER;
  }

  /** The one write a non-resting agent gets: a wrap-up prompt once, or one Escape per question. */
  async #nudge(target: Switch, latest: RawAgentSnapshot, progress: WrapUpProgress, admission: RestartAdmission | undefined,
    effectiveWorking: boolean, watch: AgentWatch): Promise<PhaseEnd> {
    const { message, record } = target;
    if (effectiveWorking && !progress.wrapUpSent) {
      const prompted = await this.#inOrder(target, async (): Promise<PhaseEnd | typeof DEFER> => {
        const draft = await this.#draftCheck(target, true);
        if (draft.kind !== "continue") return draft;
        if (watch.expired) return DEFER;
        if (this.#stillTheAgent(target) === undefined) return { kind: "reply", reply: this.#gone(message) };
        const sent = await this.#effect(admission, "wrap-up",
          effect => this.#options.port.submitPrompt(message.nodeId, target.caller, record.paneId, WRAP_UP_PROMPT, effect));
        return this.#writeResult(message, "wrap-up prompt", sent);
      });
      if (prompted.kind === "reply") {
        return prompted;
      }
      if (prompted.kind === "continue") progress.wrapUpSent = true;
    }
    const current = this.#stillTheAgent(target);
    if (current === undefined) return { kind: "reply", reply: this.#gone(message) };
    const question = current.state_change_seq ?? -1;
    if (current.agent_status === "blocked" && progress.escapedAt !== question) {
      if (watch.expired) return CONTINUE;
      if (this.#stillTheAgent(target) === undefined) return { kind: "reply", reply: this.#gone(message) };
      progress.escapedAt = question;
      const escaped = await this.#effect(admission, "escape",
        effect => this.#options.port.sendKeys(message.nodeId, target.caller, record.paneId, ["Escape"], effect));
      if (escaped.kind !== "done") return this.#writeResult(message, "Escape", escaped);
    }
    return CONTINUE;
  }

  /**
   * Types the exit command at an empty input box, then waits until the agent has left the feed and
   * its box has left the pane, so a box seen after this was drawn by the relaunch.
   */
  async #stop(target: Switch, watch: AgentWatch, admission: RestartAdmission | undefined, prior: RestartProcess | undefined,
    progress: Progress): Promise<PhaseEnd> {
    const { message, record } = target;
    const exited = await this.#inOrder(target, async (): Promise<PhaseEnd> => {
      const current = await this.#options.port.readProcess?.(message.nodeId, record.paneId, target.kind, target.sessionId);
      if (prior === undefined || current === undefined || !sameProcess(prior, current)
        || this.#stillTheAgent(target) === undefined) return { kind: "reply", reply: this.#unavailable(message) };
      const loginRefusal = geminiLoginRefusal(current.conversation);
      if (loginRefusal !== undefined) return { kind: "reply", reply: this.#unavailable(message, loginRefusal) };
      const draft = await this.#draftCheck(target);
      if (draft.kind === "reply") {
        return draft;
      }
      // The last look, with no lookup between it and the first key of the stop.
      const changed = this.#changedSinceAccepted(target);
      if (changed !== undefined) return { kind: "reply", reply: changed };
      watch.arm(this.#schedule, this.#options.stopWaitMs);
      const typed = await this.#effect(admission, "exit-text",
        effect => this.#options.port.sendText(message.nodeId, target.caller, record.paneId, EXIT_COMMAND, effect));
      if (typed.kind !== "done") return this.#writeResult(message, "exit command", typed);
      if (!await this.#exitTextDelivered(target, watch, admission, prior)) {
        return { kind: "reply", reply: this.#exitNotEntered(target) };
      }
      const entered = await this.#effect(admission, "enter", effect => {
        progress.enterSent = true;
        return this.#options.port.sendKeys(message.nodeId, target.caller, record.paneId, ["Enter"], effect);
      });
      // A refused Enter never reached the pane; an unanswered one may have stopped the agent.
      if (entered.kind === "refused") progress.enterSent = false;
      if (entered.kind === "unknown" && progress.enterSent) {
        return { kind: "reply", reply: this.#result(message, "stop-timeout", { sessionId: target.sessionId }) };
      }
      return this.#writeResult(message, "Enter", entered);
    });
    if (exited.kind === "reply") {
      return exited;
    }
    for (;;) {
      if (this.#stillTheAgent(target) === undefined && await this.#boxGone(target)
        && (prior === undefined || await this.#options.port.processExited?.(message.nodeId, prior) === true)) {
        progress.stopSeen = true;
        if (admission?.canWrite() === false) {
          return { kind: "reply", reply: this.#result(message, "start-failed", { sessionId: target.sessionId, startCode: "source-held" }) };
        }
        admission?.stopped();
        return CONTINUE;
      }
      if (await watch.next() === "expired") {
        return { kind: "reply", reply: this.#result(message, "stop-timeout", { sessionId: target.sessionId }) };
      }
    }
  }

  // A sign-in that ended says more than the text left in the box.
  #exitNotEntered(target: Switch): ServerMessage {
    const { message } = target;
    if (target.caller.operatorCurrent?.() !== false) return this.#result(message, "exit-not-entered");
    const reply = this.#operatorRequired(message);
    return { ...reply, message: `${reply.message}. /exit may still be in the input box.` };
  }

  async #exitTextDelivered(target: Switch, watch: AgentWatch, admission: RestartAdmission | undefined,
    prior: RestartProcess | undefined): Promise<boolean> {
    const { message, record } = target;
    while (target.caller.operatorCurrent?.() !== false && admission?.canWrite() !== false && this.#stillTheAgent(target) !== undefined) {
      const current = await this.#options.port.readProcess?.(message.nodeId, record.paneId, target.kind);
      if (prior === undefined || current === undefined || !sameProcess(prior, current)) return false;
      const screen = await this.#options.port.readScreen(message.nodeId, record.paneId);
      if (screen.kind !== "read" || watch.expired || recognizeTurnInProgress(screen.text, target.kind)
        || geminiTaskStripShowing(screen.text)) return false;
      if (recognizeGeminiDraft(screen.text, EXIT_COMMAND)) {
        const latest = this.#stillTheAgent(target);
        return latest !== undefined && isResting(latest) && admission?.canWrite() !== false
          && target.caller.operatorCurrent?.() !== false;
      }
      if (await watch.next() === "expired") return false;
    }
    return false;
  }

  async #effect(admission: RestartAdmission | undefined, phase: RestartPhase,
    dispatch: (effect: RestartEffect | undefined) => Promise<RestartStep>): Promise<RestartStep> {
    const effect = admission?.effect(phase);
    if (admission !== undefined && effect === undefined) return { kind: "unknown" };
    return await dispatch(effect);
  }

  #writeResult(message: AgentRestartMessage, write: string, result: RestartStep): PhaseEnd {
    if (result.kind === "done") return CONTINUE;
    return { kind: "reply", reply: result.kind === "refused"
      ? this.#refusedWrite(message, write, result.code) : this.#unavailable(message) };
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

  async #boxGone(target: Switch): Promise<boolean> {
    const screen = await this.#options.port.readScreen(target.message.nodeId, target.record.paneId);
    return screen.kind === "read" && !recognizeEmptyPrompt(screen.text, "gemini") && !recognizeGeminiDraft(screen.text, EXIT_COMMAND);
  }

  async #relaunch(target: Switch, admission: RestartAdmission | undefined, prior: RestartProcess | undefined,
    progress: Progress): Promise<ServerMessage> {
    const { message, record, sessionId } = target;
    if (target.caller.operatorCurrent?.() === false) {
      return this.#result(message, "start-failed", { sessionId, startCode: RESTART_OPERATOR_REQUIRED });
    }
    const back = (snapshot: RawAgentSnapshot): boolean => snapshot.pane_id === record.paneId
      && (admission === undefined || (snapshot.terminal_id === message.agentId && snapshot.name === target.name
        && snapshot.interactive_ready === true))
      && restartableKind(snapshot) === target.kind
      && usableSessionId(snapshot) === sessionId;
    const watch = new AgentWatch(this.#options.feed, message.nodeId, back);
    let finishLaunch: ReturnType<NonNullable<RestartHandlerOptions["trackLaunch"]>>;
    let confirmedIdentity: string | null | undefined;
    let launched: AgentStartActionResult | undefined;
    const herdrRun = this.#options.port.herdrRun?.(message.nodeId);
    const deadline = this.#now() + this.#options.startWaitMs;
    try {
      watch.arm(this.#schedule, this.#options.startWaitMs);
      let payload: AgentStartActionPayload | undefined;
      let previous: string | undefined;
      let started: RestartStep;
      for (let attempt = 1; ; attempt += 1) {
        const effect = admission?.effect("relaunch");
        if (admission !== undefined && effect === undefined) {
          return this.#result(message, "start-failed", { sessionId, startCode: previous ?? "source-held" });
        }
        const sent = payload ??= this.#startPayload(target);
        started = await this.#options.port.start(message.nodeId, target.caller, sent, effect, () => {
          finishLaunch = this.#options.trackLaunch?.(message.nodeId, sent, message.agentId, message.occurrenceId);
        }, () => { progress.relaunchSent = true; },
          { leftMs: deadline - this.#now(), minimumMs: attempt === 1 ? 0 : RELAUNCH_REPEAT_MIN_MS });
        if (started.kind !== "refused") break;
        // A refused start runs nothing, so its record ends here and nothing counts as sent.
        progress.relaunchSent = false;
        finishLaunch?.(undefined, undefined, true);
        finishLaunch = undefined;
        const fenced = started.code === "stale-fence" || (started.code === "busy" && previous === "stale-fence");
        if (!fenced || attempt === RELAUNCH_ATTEMPTS || !await this.#canRepeat(target, admission, prior, herdrRun, deadline)) {
          return this.#result(message, "start-failed", { sessionId, startCode: started.code });
        }
        previous = started.code;
      }
      const stopped = { sessionId };
      if (started.kind === "done") launched = started.replacement;
      if (started.kind !== "done" || (admission !== undefined && (
        started.replacement?.agentId !== message.agentId || started.replacement.paneId !== record.paneId
        || (started.replacement.sessionId !== null && started.replacement.sessionId !== sessionId)))) return this.#result(message, "start-unconfirmed", stopped);
      const confirmed = await this.#confirmRelaunch(target, watch, back, admission, prior);
      if (confirmed !== null) {
        confirmedIdentity = started.replacement?.cairnAgentId
          ?? (confirmed.cairn_agent_id_status === "bound" ? confirmed.cairn_agent_id : undefined) ?? null;
        return this.#result(message, "restarted", { ...stopped, ...this.#droppedFlags(target) });
      }
      return this.#result(message, "start-unconfirmed", stopped);
    } finally {
      watch.close();
      finishLaunch?.(confirmedIdentity, launched);
    }
  }

  /** One unclear answer ends the repeats: a second start beside a live one would corrupt the conversation. */
  async #canRepeat(target: Switch, admission: RestartAdmission | undefined, prior: RestartProcess | undefined,
    herdrRun: number | undefined, deadline: number): Promise<boolean> {
    const { message, record } = target;
    try {
      if (herdrRun === undefined || await this.#options.port.paneEmpty?.(message.nodeId, record.paneId) !== true) return false;
      if (prior !== undefined && await this.#options.port.processExited?.(message.nodeId, prior) !== true) return false;
    } catch (error) {
      this.#options.onDiagnostic?.(error);
      return false;
    }
    // Read after the awaits, so what changed during them counts.
    return this.#options.port.herdrRun?.(message.nodeId) === herdrRun
      && this.#snapshotOf(message.nodeId, message.agentId) === undefined
      && target.caller.operatorCurrent?.() !== false && admission?.canWrite() !== false
      && deadline - this.#now() >= RELAUNCH_REPEAT_MIN_MS;
  }

  #now(): number {
    return (this.#options.now ?? monotonicNowMs)();
  }

  async #confirmRelaunch(target: Switch, watch: AgentWatch, back: (record: RawAgentSnapshot) => boolean,
    admission: RestartAdmission | undefined, prior: RestartProcess | undefined): Promise<RawAgentSnapshot | null> {
    const { nodeId, agentId } = target.message;
    for (;;) {
      const latest = this.#snapshotOf(nodeId, agentId);
      if (watch.latest !== undefined && latest !== undefined && back(latest) && await this.#replacementPromptReady(target)) {
        const confirmed = await this.#confirmReplacementProcess(target, latest, back, admission, prior);
        if (confirmed !== undefined) return confirmed;
      }
      if (await watch.next() === "expired") return null;
    }
  }

  async #confirmReplacementProcess(target: Switch, latest: RawAgentSnapshot, back: (record: RawAgentSnapshot) => boolean,
    admission: RestartAdmission | undefined, prior: RestartProcess | undefined): Promise<RawAgentSnapshot | null | undefined> {
    if (prior === undefined) return null;
    const { nodeId, agentId } = target.message;
    const process = await this.#options.port.readProcess?.(nodeId, target.record.paneId, target.kind);
    const current = this.#snapshotOf(nodeId, agentId);
    if (admission?.canWrite() === false || (process !== undefined && !differentProcess(prior, process))) return null;
    if (process === undefined || current === undefined || !back(current)
      || process.permissionMode !== target.message.permissionMode) return undefined;
    return current;
  }

  async #replacementPromptReady(target: Switch): Promise<boolean> {
    const screen = await this.#options.port.readScreen(target.message.nodeId, target.record.paneId);
    return screen.kind === "read" && recognizeEmptyPrompt(screen.text, "gemini");
  }

  #startPayload(target: Switch): AgentStartActionPayload {
    const { message, record, snapshot } = target;
    const parentName = snapshot.parent_name ?? undefined;
    const parentNode = snapshot.parent_node ?? undefined;
    const self = rowIdentity(snapshot);
    const stored = this.#options.storedRoleFor?.(message.nodeId, target.kind, target.sessionId, self);
    const namedRows = parentName === undefined ? [] : this.#rowsNamed(parentName, parentNode ?? message.nodeId);
    return {
      paneId: record.paneId,
      name: target.name,
      kind: target.kind,
      args: [],
      workingDirectory: target.workingDirectory,
      ...(parentName === undefined ? {} : { parentName }),
      ...(parentNode === undefined ? {} : { parentNode }),
      ...placementField("parentAgentId", parentPlacement({ source: "relaunch", row: snapshot, namedRows })),
      ...placementField("agentRole", rolePlacement({ newConversation: false, self, stored })),
      ...recordedSettings(target),
      // Bypass needs a recorded launch, so an agent Cairn never recorded gets a new ID.
      cairnAgentId: snapshot.cairn_agent_id ?? this.#mintAgentId(),
      ...(message.permissionMode === "bypass" ? { permissionMode: "bypass" as const } : {}),
      resumeSessionId: target.sessionId,
      // The connector uses a recorded paid key only where the request names it.
      ...(snapshot.paid_key === undefined ? {} : { paidKey: snapshot.paid_key }),
    };
  }

  // A spawn the sidecar recorded is relaunched with its own flags, so only an unrecorded one drops any.
  #droppedFlags(target: Switch): Readonly<{ droppedFlags?: readonly string[] }> {
    const otherFlags = target.snapshot.observed_launch?.otherFlags;
    return target.launch !== undefined ? { droppedFlags: [] } : otherFlags === undefined ? {} : { droppedFlags: otherFlags };
  }

  async #draftCheck(target: Switch): Promise<PhaseEnd>;
  async #draftCheck(target: Switch, wrappingUp: true): Promise<PhaseEnd | typeof DEFER>;
  async #draftCheck(target: Switch, wrappingUp = false): Promise<PhaseEnd | typeof DEFER> {
    const { message, record } = target;
    const screen = await this.#options.port.readScreen(message.nodeId, record.paneId);
    if (screen.kind === "failed") {
      return target.kind === "gemini" && wrappingUp ? DEFER : this.#screenReadFailed(target, screen.reason);
    }
    if (target.kind === "gemini") return this.#geminiDraftCheck(target, screen.text, wrappingUp);
    return recognizeEmptyPrompt(screen.text, target.kind)
      ? CONTINUE
      : { kind: "reply", reply: this.#result(message, "unsent-text") };
  }

  #geminiDraftCheck(target: Switch, text: string, wrappingUp: boolean): PhaseEnd | typeof DEFER {
    const working = recognizeTurnInProgress(text, target.kind);
    if (wrappingUp) {
      if (!working) return DEFER;
      return recognizeGeminiWorkingEmptyPrompt(text) ? CONTINUE
        : { kind: "reply", reply: this.#result(target.message, "unsent-text") };
    }
    const latest = this.#stillTheAgent(target);
    if (latest !== undefined && isResting(latest) && !working && !geminiTaskStripShowing(text)) {
      if (recognizeEmptyPrompt(text, target.kind)) return CONTINUE;
      if (recognizeGeminiIdleDraft(text)) return { kind: "reply", reply: this.#result(target.message, "unsent-text") };
    }
    return { kind: "reply", reply: this.#unavailable(target.message, "Gemini input box not idle") };
  }

  #screenReadFailed(target: Switch, reason: string): Extract<PhaseEnd, { kind: "reply" }> {
    const { requestId, agentId } = target.message;
    return { kind: "reply", reply: errorMessage(requestId, "internal", `Could not read the input box of agent ${agentId}: ${reason}`) };
  }

  /** The agent as it is now: a paid record or key that changed, or work taken up, stops nothing. */
  #changedSinceAccepted(target: Switch): ServerMessage | undefined {
    const latest = this.#stillTheAgent(target);
    if (latest === undefined) return this.#gone(target.message);
    if (latest.paid_record !== undefined) return this.#unavailable(target.message, PAID_RECORD_REFUSALS[latest.paid_record]);
    if (latest.paid_key !== target.snapshot.paid_key) return this.#unavailable(target.message, "Paid key changed.");
    // Its rest is read from its screen, which the draft check has just done.
    return undefined;
  }

  /** The agent's current record while it is still the same launch of the same conversation. */
  #stillTheAgent(target: Switch): RawAgentSnapshot | undefined {
    const record = this.#options.feed.lookupKillTarget(target.message.nodeId, target.message.agentId);
    if (record?.sessionId !== target.sessionId || record.occurrenceId !== target.record.occurrenceId) {
      return undefined;
    }
    return this.#snapshotOf(target.message.nodeId, target.message.agentId);
  }

  #rowsNamed(name: string, node: string): readonly IdentityRead[] | "unreadable" {
    const named: IdentityRead[] = [];
    try {
      this.#options.feed.observeRawRecords(node, ({ record }) => {
        if (record.name === name) named.push(rowIdentity(record));
      })();
    } catch (error: unknown) {
      // A machine the registry removed has no rows to resolve the name against.
      this.#options.onDiagnostic?.(error);
      return "unreadable";
    }
    return named;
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

  #refusedWrite(message: AgentRestartMessage, write: string, code: string): ErrorMessage {
    if (code === RESTART_OPERATOR_REQUIRED) return this.#operatorRequired(message);
    const leaseCodes: ReadonlySet<string> = new Set(["not-authorized", "no-lease"]);
    return leaseCodes.has(code)
      ? errorMessage(message.requestId, "no-lease", `The ${write} to agent ${message.agentId} lost the input lease`)
      : errorMessage(message.requestId, "internal", `The ${write} to agent ${message.agentId} was refused: ${code}`);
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

function recordedSettings({ launch, snapshot }: Switch): Pick<AgentStartActionPayload, "model" | "effort"> {
  const model = launch?.model ?? snapshot.observed_launch?.model;
  const effort = launch?.effort ?? snapshot.observed_launch?.effort;
  return { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) };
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
    case "write-failed": return "Could not message the agent";
    case "paid-key": return detail ?? "Paid key unavailable";
    case "end-refused": return detail ?? AGENT_SWITCH_REFUSALS.endFailed;
    case "switch-closed": return "Switch cancelled";
    case "held": return "Source held for move";
    default: return "Switch failed";
  }
}

/** Only a conversation the member confirms as own-login may be relaunched without the gateway. */
function geminiLoginRefusal(conversation: GeminiConversationRoute | undefined): string | undefined {
  if (conversation === "own-login") return undefined;
  return conversation === "gateway" ? GEMINI_GATEWAY_REFUSAL : "Gemini conversation records cannot be read";
}
