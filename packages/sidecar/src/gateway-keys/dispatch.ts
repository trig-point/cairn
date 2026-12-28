import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import type { UplinkActionName } from "@cairn/contract/fleet";
import type { MachineAuthorityRegistry } from "../connector-uplink/machine-authority.ts";
import type { RevocableMachineRegistry } from "../connector-uplink/registry.ts";
import type { GatewayKeyAction, GatewayKeyDispatchResult } from "./coordinator.ts";

/** Inside the connector's 60 s budget cap; the gateway machine's own budget for one action is 45 s. */
export const GATEWAY_ACTION_DEADLINE_MILLISECONDS = 50_000;

export type CapabilitySource = Readonly<{ actionCapabilitiesFor(nodeId: string): readonly UplinkActionName[] }>;

/** One gateway key action through the machine authority; a failure keeps only the refusal word. */
export async function dispatchGatewayKeyAction<TAction extends GatewayKeyAction>(
  authority: MachineAuthorityRegistry,
  uplink: CapabilitySource | undefined,
  nodeId: string,
  action: TAction,
  payload: unknown,
): Promise<GatewayKeyDispatchResult<TAction>> {
  // An older connector drops an action it cannot parse without replying, so ask first.
  if (uplink?.actionCapabilitiesFor(nodeId).includes(action) !== true) return { kind: "failed", reason: "unsupported", unsent: true };
  const outcome = authority.dispatch(
    nodeId,
    { sessionKey: { nodeId, sessionId: "gateway-keys" }, ownerId: "sidecar-gateway-keys", epoch: 0 },
    action,
    payload as never,
    { deadline: Deadline.after(GATEWAY_ACTION_DEADLINE_MILLISECONDS, monotonicNowMs), mutation: false },
  );
  if (outcome.kind === "refused") return { kind: "failed", reason: outcome.reason, unsent: true };
  const { settlement } = await outcome.settled;
  if (settlement.outcome === "ok") return { kind: "ok", result: settlement.result as never };
  if (settlement.outcome === "unknown") return { kind: "failed", reason: `unknown after ${settlement.cause}` };
  return { kind: "failed", reason: refusalWord(settlement.reason), ...(settlement.cause === "reply" ? { refused: true as const } : {}) };
}

function refusalWord(reason: unknown): string {
  if (typeof reason === "string") return reason;
  const code = (reason as Readonly<{ code?: unknown }> | null)?.code;
  return typeof code === "string" ? code : "refused";
}

/** Undefined until a registry has been committed, so an empty startup state never reads as "no machines". */
export function admittedNodeIds(registry: RevocableMachineRegistry): readonly string[] | undefined {
  return registry.snapshot.generation === 0 ? undefined : [...registry.admittedGenerations().keys()];
}
