import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import { DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS } from "@cairn/contract/config";
import {
  MAX_PANE_READ_LINES,
  type AgentStartActionPayload,
  type AgentStartActionResult,
  type AgentSettingsReadActionPayload,
  type AgentSettingsReadResult,
  type AgentPaidModelReadActionPayload,
  type AgentPaidModelReadResult,
  type ConnectorActionRequestFrame,
  type AgentSwitchActionPayload,
  type AgentSwitchActionResult,
  type PromptActionResult,
  type UplinkActionName,
} from "@cairn/contract/fleet";

import type {
  AuthorityCaller,
  AuthorityOutcome,
  MachineAuthorityRegistry,
} from "../connector-uplink/machine-authority.ts";
import { withCurrentFenceReadiness, type FenceReadinessTimer } from "../connector-uplink/fence-readiness.ts";
import { RemoteKillObservationPort } from "../kill/observation-port.ts";
import type { RestartEffect, RestartProcess } from "./holds.ts";
import { RESTART_OPERATOR_REQUIRED, type ConversationHeld, type RestartableKind, type RestartCaller, type RestartPort, type RestartScreenRead, type RestartStartLimits, type RestartStep } from "./index.ts";
import type { SavedSwitchPort, SwitchPromptStep, SwitchTarget, SwitchStep } from "./saved-switch.ts";

// The whole transcript may be read, which took up to 14 s for 157 MB on a Windows machine.
const SETTINGS_READ_LIMIT_MS = 30_000;

export type RemoteRestartPortOptions = Readonly<{
  authority: MachineAuthorityRegistry;
  capabilitiesFor: (nodeId: string) => readonly UplinkActionName[] | undefined;
  callDeadlineMs: number;
  /** The relaunch's budget: a resume loads its history before herdr reports it ready. */
  startDeadlineMs: number;
  timer?: FenceReadinessTimer | undefined;
  clock?: MonotonicClock | undefined;
}>;

type Settled<TAction extends UplinkActionName> = Awaited<
  Extract<AuthorityOutcome<TAction>, { kind: "dispatched" }>["settled"]
>["settlement"];

type RestartWriteAction = "agent.prompt" | "pane.keys" | "pane.input" | "agent.start" | "agent.switch";

type RestartWritePayload<TAction extends RestartWriteAction> = Extract<
  ConnectorActionRequestFrame,
  Readonly<{ action: TAction }>
>["payload"];

// A read holds no lease, so the caller carries no owner and never raises the fence.
function readCaller(nodeId: string): AuthorityCaller {
  return { sessionKey: { nodeId, sessionId: "agent.restart" }, ownerId: "agent.restart", epoch: 0 };
}

function refusalCode(reason: unknown): string {
  if (typeof reason === "object" && reason !== null && "code" in reason && typeof reason.code === "string") {
    return reason.code;
  }
  return typeof reason === "string" ? reason : "refused";
}

function stepOf<TAction extends UplinkActionName>(settlement: Settled<TAction>): RestartStep {
  switch (settlement.outcome) {
    case "ok":
      return { kind: "done" };
    case "unknown":
      return { kind: "unknown" };
    case "unsupported":
      return { kind: "refused", code: "unsupported" };
    case "refused":
      return { kind: "refused", code: refusalCode(settlement.reason) };
  }
}

// An end is the operator's own act, so it goes out only while they are still there.
function switchGrant(action: RestartWriteAction, caller: RestartCaller, expectedLeg: object | undefined) {
  return {
    ...(action === "agent.switch" ? { operatorGrant: () => caller.operatorCurrent?.() !== false } : {}),
    // A saved switch writes only over the connection its run began on.
    ...(expectedLeg === undefined ? {} : { expectedLeg }),
  };
}

/** What a write's answer carries back to the switch. */
function writeStep<TAction extends RestartWriteAction>(action: TAction, settlement: Settled<TAction>): RestartStep {
  if (settlement.outcome !== "ok") return stepOf(settlement);
  if (action === "agent.start") return { kind: "done", replacement: settlement.result as AgentStartActionResult };
  if (action === "agent.switch") return { kind: "done", switch: (settlement.result as AgentSwitchActionResult).switch };
  if (action !== "agent.prompt") return { kind: "done" };
  const { submission } = settlement.result as PromptActionResult;
  return { kind: "done", ...(submission === undefined ? {} : { submission }) };
}

const FENCE_WAIT_EXPIRED = "fence-wait-expired";

/** The switch's writes and reads, sent over the agent's machine connector like every other action. */
export class RemoteRestartPort implements RestartPort, SavedSwitchPort {
  readonly #options: RemoteRestartPortOptions;
  readonly #clock: MonotonicClock;
  readonly #timer: FenceReadinessTimer;
  readonly #processes: RemoteKillObservationPort;

  public constructor(options: RemoteRestartPortOptions) {
    for (const [field, value] of [["callDeadlineMs", options.callDeadlineMs], ["startDeadlineMs", options.startDeadlineMs]] as const) {
      if (!Number.isInteger(value) || value <= 0) {
        throw new RangeError(`${field} must be a positive integer`);
      }
    }
    this.#options = options;
    this.#processes = new RemoteKillObservationPort({ authority: options.authority, capabilitiesFor: options.capabilitiesFor,
      budgetMs: options.callDeadlineMs, ...(options.clock === undefined ? {} : { clock: options.clock }) });
    this.#clock = options.clock ?? monotonicNowMs;
    this.#timer = options.timer ?? ((callback, delayMs) => {
      const handle = setTimeout(callback, delayMs);
      return () => clearTimeout(handle);
    });
  }

  public async readScreen(nodeId: string, paneId: string): Promise<RestartScreenRead> {
    const outcome = this.#options.authority.dispatch(
      nodeId,
      readCaller(nodeId),
      "pane.read",
      { paneId, source: "visible", lines: MAX_PANE_READ_LINES },
      { deadline: Deadline.after(this.#options.callDeadlineMs, this.#clock), mutation: false },
    );
    if (outcome.kind === "refused") {
      return { kind: "failed", reason: outcome.reason };
    }
    const { settlement } = await outcome.settled;
    return settlement.outcome === "ok"
      ? { kind: "read", text: settlement.result.text }
      : { kind: "failed", reason: settlement.outcome === "refused" ? refusalCode(settlement.reason) : settlement.outcome };
  }

  public async holdsConversation(
    nodeId: string,
    kind: RestartableKind,
    workingDirectory: string,
    sessionId: string,
  ): Promise<ConversationHeld> {
    if (!(this.#options.capabilitiesFor(nodeId) ?? []).includes("agent.sessions.list")) {
      return "unknown";
    }
    const outcome = this.#options.authority.dispatch(
      nodeId,
      readCaller(nodeId),
      "agent.sessions.list",
      { kind, workingDirectory, ...(kind === "claude" ? { sessionId } : {}) },
      { deadline: Deadline.after(this.#options.callDeadlineMs, this.#clock), mutation: false },
    );
    if (outcome.kind === "refused") {
      return "unknown";
    }
    const { settlement } = await outcome.settled;
    if (settlement.outcome !== "ok") {
      return "unknown";
    }
    const listing = settlement.result;
    if (listing.conversation !== undefined) return listing.conversation;
    if (listing.entries.some((entry) => entry.sessionId === sessionId)) {
      return "held";
    }
    // A capped or partly unreadable list cannot prove the conversation is missing.
    return listing.complete && listing.olderCount === 0 && listing.unreadable === 0 ? "not-held" : "unknown";
  }

  /** Undefined when the machine has no such read, or it failed or ran out of time. */
  public async readSettings(nodeId: string, payload: AgentSettingsReadActionPayload): Promise<AgentSettingsReadResult | undefined> {
    const outcome = this.#options.authority.dispatch(nodeId, readCaller(nodeId), "agent.settings.read", payload,
      { deadline: Deadline.after(SETTINGS_READ_LIMIT_MS, this.#clock), mutation: false });
    if (outcome.kind === "refused") return undefined;
    const { settlement } = await outcome.settled;
    return settlement.outcome === "ok" ? settlement.result : undefined;
  }

  /** Unreadable covers a machine with no such question, a refusal and no answer in time. */
  public async readPaidModel(nodeId: string, payload: AgentPaidModelReadActionPayload): Promise<AgentPaidModelReadResult> {
    const outcome = this.#options.authority.dispatch(nodeId, readCaller(nodeId), "agent.paid-model.read", payload,
      { deadline: Deadline.after(this.#options.callDeadlineMs, this.#clock), mutation: false });
    if (outcome.kind === "refused") return { answer: "unreadable" };
    const { settlement } = await outcome.settled;
    return settlement.outcome === "ok" ? settlement.result : { answer: "unreadable" };
  }

  public async readProcess(nodeId: string, paneId: string, kind: RestartableKind, conversationId?: string): ReturnType<NonNullable<RestartPort["readProcess"]>> {
    const reading = await this.#processes.captureProcesses({ nodeId, paneId, caller: readCaller(nodeId),
      agentKind: kind, maxProcesses: 128, ...(conversationId === undefined ? {} : { conversationId }) });
    if (reading.kind !== "ok" || reading.capture.agent.kind !== "identified") return undefined;
    const pid = reading.capture.agent.pid;
    const process = reading.capture.processes.find(process => process.pid === pid);
    const permissionMode = reading.capture.agent.permissionMode;
    return process?.identity.kind === "valid" ? { pid, startedAtMs: process.identity.startedAtMs,
      ...(permissionMode === undefined ? {} : { permissionMode }),
      ...(reading.capture.geminiConversation === undefined ? {} : { conversation: reading.capture.geminiConversation }) } : undefined;
  }

  public async processExited(nodeId: string, process: RestartProcess): Promise<boolean> {
    const reading = await this.#processes.rereadProcesses({ nodeId, caller: readCaller(nodeId), pids: [process.pid] });
    const row = reading.kind === "ok" ? reading.rows.get(process.pid) : undefined;
    return row?.kind === "absent" || ((row?.kind === "valid" || row?.kind === "identity")
      && row.startedAtMs > process.startedAtMs);
  }

  public async submitPrompt(nodeId: string, caller: RestartCaller, paneId: string, text: string, effect?: RestartEffect): Promise<RestartStep> {
    return await this.#write(nodeId, caller, "agent.prompt", { paneId, text }, this.#options.callDeadlineMs, effect);
  }

  public async sendKeys(nodeId: string, caller: RestartCaller, paneId: string, keys: readonly string[], effect?: RestartEffect): Promise<RestartStep> {
    return await this.#write(nodeId, caller, "pane.keys", { paneId, keys: [...keys] }, this.#options.callDeadlineMs, effect);
  }

  public async sendText(nodeId: string, caller: RestartCaller, paneId: string, text: string, effect?: RestartEffect): Promise<RestartStep> {
    return await this.#write(nodeId, caller, "pane.input", { paneId, text }, this.#options.callDeadlineMs, effect);
  }

  public async start(nodeId: string, caller: RestartCaller, payload: AgentStartActionPayload, effect?: RestartEffect,
    beforeDispatch?: () => void, onSent?: () => void, limits?: RestartStartLimits): Promise<RestartStep> {
    const leftMs = limits?.leftMs ?? Number.POSITIVE_INFINITY;
    const budgetMs = Math.max(1, Math.floor(Math.min(this.#options.startDeadlineMs, DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS, leftMs)));
    return await this.#write(nodeId, caller, "agent.start", payload, budgetMs, effect, beforeDispatch, onSent, limits?.minimumMs);
  }

  public connection(nodeId: string): object | undefined {
    return this.#options.authority.controlReadiness(nodeId).leg;
  }

  public async switchStep(nodeId: string, caller: RestartCaller, payload: AgentSwitchActionPayload, link: object): Promise<SwitchStep> {
    // The end waits for the process to leave, so it gets what a start gets.
    const budgetMs = payload.step === "end" ? this.#options.startDeadlineMs : this.#options.callDeadlineMs;
    const step = await this.#write(nodeId, caller, "agent.switch", payload, budgetMs, undefined, undefined, undefined, 0, link);
    if (step.kind !== "done") return step;
    return step.switch === undefined ? { kind: "unknown" } : { kind: "done", switch: step.switch };
  }

  public async promptWrapUp(nodeId: string, caller: RestartCaller, { paneId, sessionId, terminalId }: SwitchTarget,
    text: string, link: object): Promise<SwitchPromptStep> {
    const step = await this.#write(nodeId, caller, "agent.prompt",
      { paneId, text, verifySubmission: true, composerGuard: true, inputLineCheck: true, expectedAgent: { sessionId, terminalId } },
      this.#options.callDeadlineMs, undefined, undefined, undefined, 0, link);
    // No reading of the box is no proof that the message was taken.
    return step.kind === "done" ? { kind: "done", submission: step.submission ?? "unconfirmed" } : step;
  }

  public async escapeQuestion(nodeId: string, caller: RestartCaller, { paneId, terminalId }: SwitchTarget, link: object): Promise<RestartStep> {
    return await this.#write(nodeId, caller, "pane.keys", { paneId, keys: ["Escape"], expectedTerminalId: terminalId },
      this.#options.callDeadlineMs, undefined, undefined, undefined, 0, link);
  }

  public herdrRun(nodeId: string): number | undefined {
    return this.#options.authority.controlReadiness(nodeId).daemonGeneration;
  }

  public async paneEmpty(nodeId: string, paneId: string): Promise<boolean> {
    const outcome = this.#options.authority.dispatch(nodeId, readCaller(nodeId), "pane.occupancy", { paneId },
      { deadline: Deadline.after(this.#options.callDeadlineMs, this.#clock), mutation: false });
    if (outcome.kind === "refused") return false;
    const { settlement } = await outcome.settled;
    return settlement.outcome === "ok" && settlement.result.status === "empty";
  }

  async #write<TAction extends RestartWriteAction>(
    nodeId: string,
    caller: RestartCaller,
    action: TAction,
    payload: RestartWritePayload<TAction>,
    budgetMs: number,
    effect: RestartEffect | undefined,
    beforeDispatch?: () => void,
    onSent?: () => void,
    minimumMs = 0,
    expectedLeg?: object,
  ): Promise<RestartStep> {
    const startedAt = this.#clock();
    const deadline = Deadline.after(budgetMs, this.#clock);
    const ready = await withCurrentFenceReadiness<AuthorityOutcome<TAction> | typeof RESTART_OPERATOR_REQUIRED | typeof FENCE_WAIT_EXPIRED | undefined>({
      authority: this.#options.authority,
      nodeId,
      deadline,
      timer: this.#timer,
      runReady: () => caller.operatorCurrent?.() === false ? RESTART_OPERATOR_REQUIRED
        // The fence wait is over here, so this is what the start would really get.
        : deadline.remainingMs() < minimumMs ? FENCE_WAIT_EXPIRED
        : this.#options.authority.dispatch(nodeId, caller, action, payload as never, { deadline, mutation: true,
          ...(effect === undefined ? {} : { restartEffect: effect }),
          ...(beforeDispatch === undefined ? {} : { beforeDispatch }),
          ...(onSent === undefined ? {} : { onSent }),
          ...(action === "agent.start" ? { restartRelaunch: true } : {}),
          ...(caller.operatorCurrent === undefined ? {} : { restartOperatorCurrent: caller.operatorCurrent }),
          ...switchGrant(action, caller, expectedLeg),
        }),
      onTimedOut: () => action === "agent.start" ? FENCE_WAIT_EXPIRED : undefined,
      onWaitRejected: () => undefined,
    });
    if (ready === undefined) {
      if (action === "agent.prompt") this.#options.authority.promptNotDispatched("not-connected", this.#clock() - startedAt, undefined);
      return { kind: "refused", code: "not-connected" };
    }
    if (ready === RESTART_OPERATOR_REQUIRED || ready === FENCE_WAIT_EXPIRED) return { kind: "refused", code: ready };
    if (ready.kind === "refused") {
      return { kind: "refused", code: ready.reason };
    }
    const { settlement } = await ready.settled;
    if (effect !== undefined && settlement.requestId !== effect.id) return { kind: "unknown" };
    return writeStep(action, settlement);
  }
}
