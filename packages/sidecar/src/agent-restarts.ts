import type { AgentRestartsResultMessage } from "@cairn/contract";
import type { UplinkActionName } from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";

import { isLiveAutomation, isLiveOperator } from "./access/index.ts";
import type { AuthorityCaller, MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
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

async function askMachine(options: AgentRestartsOptions, nodeId: string, dismiss: string | undefined): Promise<MachineRestarts> {
  const silent = (reason: string): MachineRestarts => ({ nodeId, state: "no-answer", reason });
  if (!options.isConnectedFor(nodeId)) return silent("not connected");
  if (!options.capabilitiesFor(nodeId).includes("agent.restarts")) return silent("its Cairn does not list restarts");
  const outcome = options.authority.dispatch(nodeId, restartsCaller(nodeId), "agent.restarts",
    dismiss === undefined ? {} : { dismiss },
    { deadline: Deadline.after(options.callDeadlineMs, options.clock ?? monotonicNowMs), mutation: false });
  if (outcome.kind === "refused") return silent(refusalWords(outcome.reason));
  const { settlement } = await outcome.settled;
  if (settlement.outcome === "unknown") return silent(settlement.cause);
  if (settlement.outcome !== "ok") return silent(settlement.outcome === "unsupported" ? "unsupported" : refusalWords(settlement.reason));
  const { result } = settlement;
  const words = result.refused === undefined ? {} : { refused: result.refused };
  if (result.state === "waiting" || result.entries === undefined || result.since === undefined) return { nodeId, state: result.state, ...words };
  return { nodeId, state: result.state, since: result.since, entries: result.entries.map((entry) => ({ ...entry })), ...words };
}

/** Asks one machine or all of them at once; one that does not answer is named, never left out. */
export function agentRestartsDisposition(options: AgentRestartsOptions): RouterDispositionTable["agent.restarts.request"] {
  return { kind: "handler", handle({ requestId, nodeId, dismiss }, context) {
    // The list carries folders and session IDs, and a dismissal changes what restarts.
    const mayUse = () => isLiveOperator(context) || isLiveAutomation(context);
    if (!mayUse()) {
      context.send(operatorRequired(requestId));
      return;
    }
    if (dismiss !== undefined && nodeId === undefined) {
      context.send({ type: "error", requestId, code: "validation-failed", message: "A dismissal names its machine" });
      return;
    }
    const members = new Set(options.members());
    if (nodeId !== undefined && !members.has(nodeId)) {
      context.send({ type: "error", requestId, code: "not-found", message: `Unknown machine ${nodeId}` });
      return;
    }
    // Not awaited: the page asks every 10 seconds, and a slow machine must not hold this connection's input.
    void Promise.all((nodeId === undefined ? [...members] : [nodeId]).map((member) => askMachine(options, member, dismiss)))
      .then((machines) => {
        // A sign-in or lane credential can end while the machines answer.
        context.send(mayUse() ? { type: "agent.restarts.result", requestId, machines } : operatorRequired(requestId));
      }).catch(options.diagnostics);
  } };
}
