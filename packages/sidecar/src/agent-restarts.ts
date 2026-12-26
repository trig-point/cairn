import type { AgentRestartsResultMessage } from "@cairn/contract";
import type { UplinkActionName } from "@cairn/contract/fleet";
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

type SwitchAct = Readonly<{ step: "start" | "cancel"; switchId: string }>;

/** Why the machine did not act on the switch, or nothing when it did. */
async function actOnSwitch(options: AgentRestartsOptions, nodeId: string, act: SwitchAct): Promise<string | undefined> {
  if (!options.capabilitiesFor(nodeId).includes("agent.switch")) return "its Cairn saves no switch";
  const outcome = options.authority.dispatch(nodeId, restartsCaller(nodeId), "agent.switch", act,
    { deadline: Deadline.after(options.callDeadlineMs, options.clock ?? monotonicNowMs), mutation: true });
  if (outcome.kind === "refused") return refusalWords(outcome.reason);
  const { settlement } = await outcome.settled;
  if (settlement.outcome === "ok") return undefined;
  if (settlement.outcome === "unknown") return settlement.cause;
  return settlement.outcome === "unsupported" ? "unsupported" : refusalWords(settlement.reason);
}

async function askMachine(options: AgentRestartsOptions, nodeId: string, dismiss: string | undefined, act?: SwitchAct): Promise<MachineRestarts> {
  const silent = (reason: string): MachineRestarts => ({ nodeId, state: "no-answer", reason });
  if (!options.isConnectedFor(nodeId)) return silent("not connected");
  if (!options.capabilitiesFor(nodeId).includes("agent.restarts")) return silent("its Cairn does not list restarts");
  const unchanged = act === undefined ? undefined : await actOnSwitch(options, nodeId, act);
  const outcome = options.authority.dispatch(nodeId, restartsCaller(nodeId), "agent.restarts",
    dismiss === undefined ? {} : { dismiss },
    { deadline: Deadline.after(options.callDeadlineMs, options.clock ?? monotonicNowMs), mutation: false });
  if (outcome.kind === "refused") return silent(refusalWords(outcome.reason));
  const { settlement } = await outcome.settled;
  if (settlement.outcome === "unknown") return silent(settlement.cause);
  if (settlement.outcome !== "ok") return silent(settlement.outcome === "unsupported" ? "unsupported" : refusalWords(settlement.reason));
  const { result } = settlement;
  const refused = unchanged ?? result.refused;
  const words = refused === undefined ? {} : { refused };
  if (result.state === "waiting" || result.entries === undefined || result.since === undefined) return { nodeId, state: result.state, ...words };
  return { nodeId, state: result.state, since: result.since, entries: result.entries.map((entry) => ({ ...entry })), ...words };
}

/** Asks one machine or all of them at once; one that does not answer is named, never left out. */
export function agentRestartsDisposition(options: AgentRestartsOptions): RouterDispositionTable["agent.restarts.request"] {
  return { kind: "handler", handle({ requestId, nodeId, dismiss, switchId, switchStep }, context) {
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
    const act = switchStep === undefined || switchId === undefined ? undefined : { step: switchStep, switchId };
    if ((switchStep !== undefined || switchId !== undefined) && (act === undefined || nodeId === undefined)) {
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
