import { randomUUID } from "node:crypto";

import {
  AGENT_MODEL_RESTART_OUTCOMES,
  RESUME_SESSION_ID_PATTERN,
  type AgentModelRestartMessage,
  type AgentModelRestartOutcome,
  type AgentModelRestartResultMessage,
  type AgentPermissionMode,
  type AgentRole,
  type AgentRestartMessage,
  type AgentRestartOutcome,
  type AgentRestartResultMessage,
  type AgentSpeedRestartMessage,
  type AgentSpeedRestartResultMessage,
  type ErrorMessage,
  type ServerMessage,
} from "@cairn/contract";
import { AGENT_SWITCH_REFUSALS, startRefusalDisplay } from "@cairn/contract/fleet";
import type { AgentPaidModelReadActionPayload, AgentPaidModelReadResult, GeminiConversationRoute, ManagedRoute, RawAgentSnapshot, ConversationCheck } from "@cairn/contract/fleet";

import type { AuthorityCaller } from "../connector-uplink/machine-authority.ts";
import { agentKindForSnapshot } from "../feed/index.ts";
import type {
  FeedSubscription,
  KillTargetRecord,
  RawRecordObserver,
  RosterCompleteListener,
} from "../feed/index.ts";
import type { InputOrigin } from "../input/index.ts";
import { afterTakeover, type LeaseRegistry, type LeaseTakeover } from "../lease/index.ts";
import { placementField, rolePlacement, type IdentityRead, type StoredRoleRead } from "../start-placement.ts";
import { paidCodexModelAnswer } from "../paid-codex-model.ts";
import { PAID_RECORD_REFUSALS } from "./paid-record.ts";
import type { RestartableKind, RestartCaller, RestartScreenRead, RestartStep, RestartTimer } from "./port.ts";
import { runSavedSwitch, type SavedSwitchDependencies, type SavedSwitchOutcome, type SavedSwitchPort } from "./saved-switch.ts";
import { type RestartAdmission, type RestartProcess } from "./holds.ts";

export type { RestartableKind, RestartCaller, RestartScreenRead, RestartStep, RestartTimer };

type ObservedRestartProcess = RestartProcess & Readonly<{
  permissionMode?: AgentPermissionMode;
  conversation?: GeminiConversationRoute;
}>;

export const RESTART_OPERATOR_REQUIRED = "operator-session-required";

/** Whether the machine holds the conversation for the folder; unknown when its list cannot say. */
export type ConversationHeld = ConversationCheck | "unknown";

const CONVERSATION_REFUSALS = {
  "not-held": "no-conversation",
  unreadable: "conversation-unreadable",
  "saved-twice": "conversation-saved-twice",
  "profile-unverified": "profile-pinned",
} as const satisfies Readonly<Record<Exclude<ConversationCheck, "held">, AgentRestartOutcome>>;

/** The machine writes and reads a switch makes, each bounded by the port's own call deadline. */
export interface RestartPort {
  readScreen(nodeId: string, paneId: string): Promise<RestartScreenRead>;
  holdsConversation(nodeId: string, kind: RestartableKind, workingDirectory: string, sessionId: string): Promise<ConversationHeld>;
  readPaidModel?(nodeId: string, payload: AgentPaidModelReadActionPayload): Promise<AgentPaidModelReadResult>;
  readProcess?(nodeId: string, paneId: string, kind: RestartableKind, conversationId?: string): Promise<ObservedRestartProcess | undefined>;
}

export interface RestartFeedView {
  lookupKillTarget(nodeId: string, agentId: string): KillTargetRecord | undefined;
  observeRawRecords(nodeId: string, observer: RawRecordObserver): FeedSubscription;
  onRosterComplete(listener: RosterCompleteListener): FeedSubscription;
  onAuthoritativeList: SavedSwitchDependencies["feed"]["onAuthoritativeList"];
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
  admitRestart?: (nodeId: string, target: Readonly<{ paneId: string; sessionId: string }>, caller: AuthorityCaller) => RestartAdmission | undefined | Promise<RestartAdmission | undefined>;
  feed: RestartFeedView;
  onDiagnostic?: (error: unknown) => void;
  port: RestartPort;
  /** Carries the saved switch. */
  switchPort: SavedSwitchPort;
  /** The gateway route a gateway machine's agent has to come back on; undefined on its own login. */
  expectedRouteFor?: (nodeId: string) => ManagedRoute | undefined;
  leases: Pick<LeaseRegistry, "authorizeSessionMutation">;
  isConnectedFor: (nodeId: string) => boolean;
  resumeFor: (nodeId: string) => boolean;
  museSwitchFor?: (nodeId: string) => boolean;
  bypassFor: (nodeId: string) => "allowed" | "not-allowed" | undefined;
  accountRefusalFor: (nodeId: string, kind: string) => string | undefined;
  /** Asked before the stop, so an agent is never stopped for a start that would be refused. */
  gatewayStartRefusal?: (nodeId: string, kind: string, paid: boolean) => string | undefined;
  /** The role set now for a conversation, which every switch starts with. */
  storedRoleFor?: (nodeId: string, kind: string, sessionId: string, identity: IdentityRead) => StoredRoleRead;
  /** Why a relaunch on that paid key is refused; without it, every paid switch is. */
  paidKeyRefusalFor?: (nodeId: string, name: string) => Promise<string | undefined>;
  requireLaunchSlot?: (nodeId: string) => void;
  /** Drops the model and effort this host recorded for the pane's launch: a switch is about to change them. */
  forgetLaunchModel?: (nodeId: string, paneId: string) => void;
  /** How long a working agent has to finish its step before the switch gives up, stopping nothing. */
  wrapUpWaitMs: number;
  schedule?: RestartTimer;
  /** Keeps terminal input from landing between an empty-box read and the write that follows it. */
  inAgentOrder?: AgentInputOrder;
}>;

type RestartMessage = AgentRestartMessage | AgentModelRestartMessage | AgentSpeedRestartMessage;

/** The machine's fixed refusal words that a model switch's page is told as an outcome of its own. */
const MODEL_REFUSAL_OUTCOMES: ReadonlyMap<string, AgentModelRestartOutcome> = new Map([
  [AGENT_SWITCH_REFUSALS.busy, "working"],
  [AGENT_SWITCH_REFUSALS.question, "question"],
  [AGENT_SWITCH_REFUSALS.draft, "draft"],
  [AGENT_SWITCH_REFUSALS.backgroundTask, "background-task"],
  [AGENT_SWITCH_REFUSALS.queued, "queued"],
  [AGENT_SWITCH_REFUSALS.input, "screen-unread"],
  [AGENT_SWITCH_REFUSALS.open, "in-progress"],
  [AGENT_SWITCH_REFUSALS.sameModel, "same-pair"],
  [AGENT_SWITCH_REFUSALS.modelNotServed, "model-not-served"],
  [AGENT_SWITCH_REFUSALS.modelsUnread, "models-unread"],
  [AGENT_SWITCH_REFUSALS.modelNotPassed, "model-not-passed"],
  [AGENT_SWITCH_REFUSALS.modeUnread, "mode-unread"],
  [startRefusalDisplay(AGENT_SWITCH_REFUSALS.modeUnread), "mode-unread"],
  [AGENT_SWITCH_REFUSALS.bypass, "bypass-not-allowed"],
]);

type Switch = Readonly<{
  message: RestartMessage;
  caller: RestartCaller;
  record: KillTargetRecord;
  snapshot: RawAgentSnapshot;
  kind: RestartableKind;
  sessionId: string;
  workingDirectory: string;
  name: string;
  /** null is no role; absent is not known. */
  agentRole?: AgentRole | null;
}>;

type PhaseEnd =
  | Readonly<{ kind: "continue" }>
  | Readonly<{ kind: "reply"; reply: ServerMessage }>;

function errorMessage(requestId: string, code: ErrorMessage["code"], message: string): ErrorMessage {
  return { type: "error", requestId, code, message };
}

function takes(message: RestartMessage, kind: RestartableKind): boolean {
  if (message.type === "agent.speed.restart") return kind === "codex";
  if (message.type !== "agent.restart") return kind === "gemini";
  return kind !== "muse" || message.forRole !== true;
}

/** The mode a click asks to change to: a model switch and a restart for the role keep the running one. */
function changedMode(message: RestartMessage): AgentPermissionMode | undefined {
  return message.type === "agent.restart" && message.forRole !== true ? message.permissionMode : undefined;
}

function currentMode(snapshot: RawAgentSnapshot): AgentPermissionMode {
  return (snapshot.live_permission_mode ?? snapshot.permission_mode) === "bypass" ? "bypass" : "default";
}

function restartableKind(snapshot: RawAgentSnapshot): RestartableKind | undefined {
  const kind = agentKindForSnapshot(snapshot);
  return kind === "claude" || kind === "gemini" || kind === "codex" || kind === "muse" ? kind : undefined;
}

function claudeLaunchRefusal({ observed_launch: launch }: RawAgentSnapshot): AgentRestartOutcome | undefined {
  if (launch === undefined) return "not-read-yet";
  if (launch.profilePinned === true) return "profile-pinned";
  return launch.homeFolder === true ? "home-folder" : undefined;
}

/**
 * Switches an agent between default and bypass permissions (CAI-2354). A switch is saved on
 * the agent's own machine, which ends the process and starts it again (CAI-7062, CAI-7068).
 *
 * Who may switch: with Access configured, only a signed-in operator. Without Access the token is
 * the operator's credential, and a token holder can already start a bypass agent with agent.start,
 * so the control there is the machine's allowBypass, which a switch into bypass honors as well.
 */
export class AgentRestartHandler {
  readonly #options: RestartHandlerOptions;
  readonly #schedule: RestartTimer;
  readonly #inAgentOrder: AgentInputOrder;
  readonly #inFlight = new Set<string>();

  public constructor(options: RestartHandlerOptions) {
    if (!Number.isInteger(options.wrapUpWaitMs) || options.wrapUpWaitMs <= 0) {
      throw new RangeError("wrapUpWaitMs must be a positive integer");
    }
    this.#options = options;
    this.#schedule = options.schedule ?? ((callback, delayMs) => {
      const handle = setTimeout(callback, delayMs);
      return () => clearTimeout(handle);
    });
    this.#inAgentOrder = options.inAgentOrder ?? (async (_nodeId, _sessionId, _occurrenceId, operation) => await operation());
  }

  public async handle(message: RestartMessage, ownerId: string, origin: InputOrigin, operatorCurrent: () => boolean,
    liveOperator: () => boolean = () => false, takeover?: LeaseTakeover): Promise<ServerMessage> {
    if (origin !== "operator") return this.#operatorRequired(message);
    // Money is the operator's: a paid row needs the live one on every host, where an ordinary row may need less.
    const paidRow = this.#snapshotOf(message.nodeId, message.agentId)?.paid_key !== undefined;
    // Before the take-over: a click that meets a running switch must leave it the control it writes under.
    const flightKey = `${message.nodeId}\u0000${message.agentId}`;
    if (this.#inFlight.has(flightKey)) {
      return this.#result(message, "in-progress");
    }
    const prepared = this.#prepare(message, ownerId, paidRow ? () => operatorCurrent() && liveOperator() : operatorCurrent,
      takeover);
    if (prepared.kind === "reply") {
      return prepared.reply;
    }
    const { target } = prepared;
    this.#inFlight.add(flightKey);
    let admission: RestartAdmission | undefined;
    try {
      const admitted = await this.#admit(target);
      if (admitted === "refused") return this.#unavailable(message);
      admission = admitted.admission;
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
  async #admit({ message, record, sessionId, caller }: Switch): Promise<Readonly<{ admission: RestartAdmission | undefined }> | "refused"> {
    if (this.#options.admitRestart === undefined) return { admission: undefined };
    try {
      const admission = await this.#options.admitRestart(message.nodeId, { paneId: record.paneId, sessionId }, caller);
      return admission === undefined ? "refused" : { admission };
    } catch (error: unknown) {
      this.#options.onDiagnostic?.(new Error("Source admission failed", { cause: error }));
      return "refused";
    }
  }

  async #paidRowRefusal({ message, snapshot, kind, sessionId }: Switch): Promise<string | undefined> {
    return snapshot.paid_key === undefined ? undefined : await this.#paidKeyRefusal(message.nodeId, snapshot.paid_key, kind, sessionId);
  }

  async #paidKeyRefusal(nodeId: string, name: string, kind: RestartableKind, sessionId: string): Promise<string | undefined> {
    if (kind === "codex") {
      const answer = await paidCodexModelAnswer(name, () => this.#options.port.readPaidModel?.(nodeId, { name, sessionId }),
        error => this.#options.onDiagnostic?.(new Error("Paid model question failed", { cause: error })));
      return typeof answer === "string" ? answer : undefined;
    }
    return this.#options.paidKeyRefusalFor === undefined ? "Paid keys could not be read. Try again."
      : await this.#options.paidKeyRefusalFor(nodeId, name);
  }

  // A paid conversation needs its key, which is asked for before the stop, and no subscription.
  #routeRefusal(nodeId: string, snapshot: RawAgentSnapshot, kind: RestartableKind): string | undefined {
    const paid = snapshot.paid_key !== undefined || snapshot.paid_record !== undefined;
    // A gateway conversation needs no sign-in of the machine's own.
    return paid || snapshot.gemini_route === "gateway" ? undefined : this.#options.accountRefusalFor(nodeId, kind);
  }

  #prepare(request: RestartMessage, ownerId: string, operatorCurrent: () => boolean,
    takeover: LeaseTakeover | undefined): Readonly<{ kind: "ready"; target: Switch }> | Extract<PhaseEnd, { kind: "reply" }> {
    let message = request;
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
    const taken = afterTakeover(message, leaseKey, takeover);
    if ("code" in taken) return reply(taken);
    message = taken;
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
    if (kind === undefined || !takes(message, kind) || workingDirectory === undefined || !this.#options.resumeFor(message.nodeId)
      || (kind === "muse" && this.#options.museSwitchFor?.(message.nodeId) !== true)) {
      return reply(this.#result(message, "unsupported"));
    }
    if (name === undefined || name.trim().length === 0) {
      return reply(this.#result(message, "no-name"));
    }
    if (message.type === "agent.speed.restart" && (snapshot.codex_speed === undefined
      || snapshot.paid_key !== undefined || snapshot.paid_record !== undefined)) return reply(this.#result(message, "unsupported"));
    if (!RESUME_SESSION_ID_PATTERN.test(sessionId)) {
      return reply(this.#result(message, "no-conversation"));
    }
    const role = this.#role(message, snapshot, kind, sessionId);
    if ("refused" in role) return reply(role.refused);
    const wantedMode = changedMode(message);
    if ((kind === "claude" || ((kind === "muse" || kind === "codex") && snapshot.live_permission_mode !== undefined))
      && currentMode(snapshot) === wantedMode) {
      return reply(this.#result(message, "same-mode"));
    }
    const unready = kind === "claude" ? claudeLaunchRefusal(snapshot) : undefined;
    if (unready !== undefined) return reply(this.#result(message, unready));
    if (wantedMode === "bypass" && this.#options.bypassFor(message.nodeId) !== "allowed") {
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
        ...role,
      },
    };
  }

  /** A restart for the role needs one set that the agent did not start with, or whose start role is unknown. */
  #role(message: RestartMessage, snapshot: RawAgentSnapshot, kind: RestartableKind,
    sessionId: string): Readonly<{ agentRole?: AgentRole | null }> | Readonly<{ refused: ServerMessage }> {
    if (message.type === "agent.speed.restart") return snapshot.started_role === undefined ? {} : { agentRole: snapshot.started_role };
    const identity = { status: snapshot.cairn_agent_id_status, cairnAgentId: snapshot.cairn_agent_id };
    const stored = this.#options.storedRoleFor?.(message.nodeId, kind, sessionId, identity);
    const placed = rolePlacement({ newConversation: false, self: identity, stored });
    if (message.type === "agent.restart" && message.forRole === true) {
      if (stored === undefined || stored === "unreadable") return { refused: this.#unavailable(message, "Saved roles unreadable") };
      if (placed.kind !== "known" || placed.value === snapshot.started_role) return { refused: this.#result(message, "same-mode") };
    }
    return placementField("agentRole", placed);
  }

  /** The last check of the conversation, then the saved switch carries it from here. */
  async #switch(target: Switch, admission: RestartAdmission | undefined): Promise<ServerMessage> {
    const { message, caller } = target;
    // Muse preflight looks up the exact session while the original process still holds it.
    const refused = target.kind === "muse" ? undefined : await this.#conversationRefusal(target);
    if (refused !== undefined) return refused;
    const changed = changedMode(message);
    if (target.kind === "gemini" && changed !== undefined) {
      const process = await this.#options.port.readProcess?.(message.nodeId, target.record.paneId, target.kind, target.sessionId);
      if (process?.permissionMode === undefined) return this.#unavailable(message, startRefusalDisplay(AGENT_SWITCH_REFUSALS.modeUnread));
      if (process.permissionMode === changed) return this.#result(message, "same-mode");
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
      occurrenceId: message.occurrenceId, caller,
      aim: message.type === "agent.restart" ? { permissionMode: message.permissionMode }
        : message.type === "agent.speed.restart" ? { codexSpeed: message.codexSpeed }
          : { model: { model: message.model, effort: message.effort } },
      ...(target.agentRole === undefined ? {} : { agentRole: target.agentRole }),
      ...(message.type === "agent.restart" && message.forRole !== undefined ? { forRole: message.forRole } : {}),
      ...(expectedRoute === undefined ? {} : { expectedRoute }) }, {
      feed: this.#options.feed,
      port: this.#options.switchPort,
      paidKeyRefusalFor: async (nodeId, name) => await this.#paidKeyRefusal(nodeId, name, target.kind, target.sessionId),
      startRefusal: (nodeId, paid) => this.#options.gatewayStartRefusal?.(nodeId, target.kind, paid),
      inAgentOrder: this.#inAgentOrder,
      schedule: this.#schedule,
      wrapUpWaitMs: this.#options.wrapUpWaitMs,
      forgetModelAfterEnd: () => this.#options.forgetLaunchModel?.(message.nodeId, target.record.paneId),
      onDiagnostic: (text, error) => this.#options.onDiagnostic?.(error === undefined ? text : new Error(text, { cause: error })),
      ...(admission === undefined ? {} : { canWrite: () => admission.canWrite() }),
    });
    return this.#switchReply(target, switchId, outcome);
  }

  #switchReply({ message, sessionId }: Switch, switchId: string, outcome: SavedSwitchOutcome): ServerMessage {
    const answer = switchAnswer(outcome);
    switch (answer.kind) {
      case "saved": return { ...this.#result(message, "switching", { sessionId }), switchId };
      // Only a permission switch writes a wrap-up, so only it can meet these two.
      case "unsent-text":
      case "wrap-up-timeout": return this.#result(message, answer.kind);
      case "operator-required": return this.#operatorRequired(message);
      case "gone": return this.#gone(message);
      case "unavailable": {
        if (message.type === "agent.restart" && answer.words === AGENT_SWITCH_REFUSALS.sameMode) {
          return this.#result(message, "same-mode");
        }
        if (message.type !== "agent.model.restart") return this.#unavailable(message, startRefusalDisplay(answer.words));
        const outcome = MODEL_REFUSAL_OUTCOMES.get(answer.words);
        return outcome === undefined ? this.#unavailable(message, startRefusalDisplay(answer.words)) : this.#modelResult(message, outcome);
      }
    }
  }

  async #conversationRefusal({ message, kind, workingDirectory, sessionId }: Switch): Promise<ServerMessage | undefined> {
    const held = await this.#options.port.holdsConversation(message.nodeId, kind, workingDirectory, sessionId);
    return held === "held" || held === "unknown" ? undefined : this.#result(message, CONVERSATION_REFUSALS[held]);
  }

  #operatorRequired(message: RestartMessage): ErrorMessage {
    if (message.type === "agent.speed.restart") {
      return errorMessage(message.requestId, RESTART_OPERATOR_REQUIRED, "Only the operator can change Codex speed");
    }
    return errorMessage(message.requestId, RESTART_OPERATOR_REQUIRED,
      `Only the operator's own session can switch an agent's ${message.type === "agent.model.restart" ? "model" : "permissions"}`);
  }

  #unavailable(message: RestartMessage, reason = "Source admission unavailable"): ErrorMessage {
    return errorMessage(message.requestId, "spawn-failed", reason);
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

  #gone(message: RestartMessage): ErrorMessage {
    return errorMessage(message.requestId, "target-not-found", `Agent ${message.agentId} left before it was stopped`);
  }

  #result(
    message: RestartMessage,
    outcome: AgentRestartOutcome,
    extra: Readonly<{ sessionId?: string }> = {},
  ): AgentRestartResultMessage | AgentModelRestartResultMessage | AgentSpeedRestartResultMessage {
    if (message.type === "agent.model.restart") return this.#modelResult(message, modelOutcome(outcome), extra);
    if (message.type === "agent.speed.restart") {
      const { requestId, nodeId, agentId, occurrenceId, codexSpeed } = message;
      return { type: "agent.speed.restart.result", requestId, nodeId, agentId, occurrenceId, codexSpeed, outcome, ...extra };
    }
    return {
      type: "agent.restart.result",
      requestId: message.requestId,
      nodeId: message.nodeId,
      agentId: message.agentId,
      occurrenceId: message.occurrenceId,
      permissionMode: message.permissionMode,
      outcome,
      ...(extra.sessionId === undefined ? {} : { sessionId: extra.sessionId }),
    };
  }

  #modelResult(message: AgentModelRestartMessage, outcome: AgentModelRestartOutcome,
    extra: Readonly<{ sessionId?: string }> = {}): AgentModelRestartResultMessage {
    const { requestId, nodeId, agentId, occurrenceId, model, effort } = message;
    return { type: "agent.model.restart.result", requestId, nodeId, agentId, occurrenceId, model, effort, outcome,
      ...(extra.sessionId === undefined ? {} : { sessionId: extra.sessionId }) };
  }
}

/** A model switch meets the permission switch's shared refusals; the ones only Claude has stay "unsupported". */
function modelOutcome(outcome: AgentRestartOutcome): AgentModelRestartOutcome {
  const shared: readonly string[] = AGENT_MODEL_RESTART_OUTCOMES;
  return shared.includes(outcome) ? outcome as AgentModelRestartOutcome : "unsupported";
}

type SwitchAnswer =
  | Readonly<{ kind: "saved" | "unsent-text" | "wrap-up-timeout" | "operator-required" | "gone" }>
  | Readonly<{ kind: "unavailable"; words: string }>;

/** What the run came to, as the page is told: the saved switch's row carries the rest. */
function switchAnswer(outcome: SavedSwitchOutcome): SwitchAnswer {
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
    case "question": return AGENT_SWITCH_REFUSALS.question;
    case "write-failed": return "Could not message the agent";
    case "paid-key": return detail ?? "Paid key unavailable";
    case "end-refused": return detail ?? AGENT_SWITCH_REFUSALS.endFailed;
    case "switch-closed": return "Switch cancelled";
    case "held": return "Source held for move";
    default: return "Switch failed";
  }
}
