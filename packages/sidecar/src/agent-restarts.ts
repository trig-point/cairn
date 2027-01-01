import { PRODUCT_NAME } from "@cairn/contract/config-values";
import type { AgentRestartsResultMessage } from "@cairn/contract";
import { AGENT_SWITCH_REFUSALS, type AgentSwitchActionPayload, type UplinkActionName } from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";

import { isLiveAutomation, isLiveOperator } from "./access/index.ts";
import type { AuthorityCaller, MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import { RESTART_OPERATOR_REQUIRED } from "./restart/index.ts";
import { operatorRequired } from "./router/feed-lease.ts";
import type { RouterDispositionTable } from "./router/router.ts";

export type AgentRestartsOptions = Readonly<{
  authority: Pick<MachineAuthorityRegistry, "dispatch">;
  capabilitiesFor: (nodeId: string) => readonly UplinkActionName[];
  isConnectedFor: (nodeId: string) => boolean;
  /** Every machine of the fleet, connected or not. */
  members: () => Iterable<string>;
  callDeadlineMs: number;
  clock?: MonotonicClock;
  diagnostics: (error: unknown) => void;
}>;

type MachineRestarts = AgentRestartsResultMessage["machines"][number];

/** A refusal is a code, or an object that carries one. */
function refusalWords(reason: unknown): string {
  const code = typeof reason === "object" && reason !== null && "code" in reason ? reason.code : reason;
  return String(code).replaceAll("-", " ");
}

// The read holds no lease, so the caller carries no owner and never raises the fence.
function restartsCaller(nodeId: string): AuthorityCaller {
  return { sessionKey: { nodeId, sessionId: "agent.restarts" }, ownerId: "agent.restarts", epoch: 0 };
}

type SwitchAct = Extract<AgentSwitchActionPayload, { step: "start" | "cancel" }>;

/** What came of a switch step: nothing where it was done. */
type StepAnswer = Readonly<{ refused?: string; unconfirmed?: true }>;

async function actOnSwitch(options: AgentRestartsOptions, nodeId: string, act: SwitchAct): Promise<StepAnswer> {
  if (!options.capabilitiesFor(nodeId).includes("agent.switch")) return { refused: `its ${PRODUCT_NAME} saves no switch` };
  const outcome = options.authority.dispatch(nodeId, restartsCaller(nodeId), "agent.switch", act,
    { deadline: Deadline.after(options.callDeadlineMs, options.clock ?? monotonicNowMs), mutation: true });
  if (outcome.kind === "refused") return { refused: refusalWords(outcome.reason) };
  const { settlement } = await outcome.settled;
  if (settlement.outcome === "ok") return {};
  if (settlement.outcome === "unknown") return { unconfirmed: true };
  if (settlement.outcome === "unsupported") return { refused: "unsupported" };
  const { reason } = settlement;
  const cause = typeof reason === "object" && reason !== null && "cause" in reason ? reason.cause : undefined;
  const words = Object.values(AGENT_SWITCH_REFUSALS).find(line => line === cause);
  return { refused: words ?? refusalWords(reason) };
}

async function askMachine(options: AgentRestartsOptions, nodeId: string, dismiss: string | undefined, act?: SwitchAct): Promise<MachineRestarts> {
  // Nothing was sent, so the step was not done.
  const unsent = (reason: string): MachineRestarts => ({ nodeId, state: "no-answer", reason, ...(act === undefined ? {} : { refused: reason }) });
  if (!options.isConnectedFor(nodeId)) return unsent("not connected");
  if (!options.capabilitiesFor(nodeId).includes("agent.restarts")) return unsent("its Cairn does not list restarts");
  const step = act === undefined ? undefined : await actOnSwitch(options, nodeId, act);
  // What came of the step is told also where the list after it is lost.
  const silent = (reason: string): MachineRestarts => ({ nodeId, state: "no-answer", reason, ...step });
  const outcome = options.authority.dispatch(nodeId, restartsCaller(nodeId), "agent.restarts",
    dismiss === undefined ? {} : { dismiss },
    { deadline: Deadline.after(options.callDeadlineMs, options.clock ?? monotonicNowMs), mutation: false });
  if (outcome.kind === "refused") return silent(refusalWords(outcome.reason));
  const { settlement } = await outcome.settled;
  if (settlement.outcome === "unknown") return silent(settlement.cause);
  if (settlement.outcome !== "ok") return silent(settlement.outcome === "unsupported" ? "unsupported" : refusalWords(settlement.reason));
  const { result } = settlement;
  const words = { ...(result.refused === undefined ? {} : { refused: result.refused }), ...step };
  if (result.state === "waiting" || result.entries === undefined || result.since === undefined) return { nodeId, state: result.state, ...words };
  return { nodeId, state: result.state, since: result.since, entries: result.entries.map((entry) => ({ ...entry })), ...words };
}

/** Asks one machine or all of them at once; one that does not answer is named, never left out. */
export function agentRestartsDisposition(options: AgentRestartsOptions): RouterDispositionTable["agent.restarts.request"] {
  return { kind: "handler", handle({ requestId, nodeId, dismiss, switchId, switchStep, next }, context) {
    // The list carries folders and session IDs, and a dismissal changes what restarts.
    const mayUse = () => isLiveOperator(context) || isLiveAutomation(context);
    if (!mayUse()) {
      context.send(operatorRequired(requestId));
      return;
    }
    // Starting stays with the person's own session, as the permission switch does; a cancel only stops a start.
    if (switchStep === "start" && !(context.inputOrigin === "operator" && isLiveOperator(context))) {
      context.send({ type: "error", requestId, code: RESTART_OPERATOR_REQUIRED, message: "Only the operator's own session can start it" });
      return;
    }
    if (dismiss !== undefined && nodeId === undefined) {
      context.send({ type: "error", requestId, code: "validation-failed", message: "A dismissal names its machine" });
      return;
    }
    const act: SwitchAct | undefined = switchStep === undefined || switchId === undefined ? undefined
      : switchStep === "start" ? { step: switchStep, switchId, ...(next === undefined ? {} : { next }) }
        : { step: switchStep, switchId };
    if ((switchStep !== undefined || switchId !== undefined || next !== undefined)
      && (act === undefined || nodeId === undefined || (next !== undefined && switchStep !== "start"))) {
      context.send({ type: "error", requestId, code: "validation-failed", message: "A switch step names its machine and switch" });
      return;
    }
    const members = new Set(options.members());
    if (nodeId !== undefined && !members.has(nodeId)) {
      context.send({ type: "error", requestId, code: "not-found", message: `Unknown machine ${nodeId}` });
      return;
    }
    // Not awaited: the page asks every 10 seconds, and a slow machine must not hold this connection's input.
    void Promise.all((nodeId === undefined ? [...members] : [nodeId]).map((member) => askMachine(options, member, dismiss, act)))
      .then((machines) => {
        // A sign-in or lane credential can end while the machines answer.
        context.send(mayUse() ? { type: "agent.restarts.result", requestId, machines } : operatorRequired(requestId));
      }).catch(options.diagnostics);
  } };
}
