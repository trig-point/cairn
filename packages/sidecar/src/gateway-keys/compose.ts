import type { MachineAuthorityRegistry } from "../connector-uplink/machine-authority.ts";
import type { GatewayCleanupPass, ModelBalancerId } from "@cairn/contract/fleet";
import type { RevocableMachineRegistry } from "../connector-uplink/registry.ts";
import { GatewayKeyCoordinator } from "./coordinator.ts";
import type { GatewayPause } from "../gateway-pause.ts";
import { admittedNodeIds, dispatchGatewayKeyAction, GATEWAY_KEY_ACTION_DEADLINE_MILLISECONDS, type CapabilitySource } from "./dispatch.ts";

export type GatewayKeyComposition = Readonly<{
  /** Absent when no model relay is configured, which turns gateway keys off. */
  gatewayNodeId: string | undefined;
  balancers: readonly ModelBalancerId[] | undefined;
  uplinkConfigured: boolean;
  fleetStateReadable: boolean;
  /** Read only once a leg is ready, so the authority and uplink may be built after this. */
  authority: () => MachineAuthorityRegistry;
  uplink: () => CapabilitySource | undefined;
  registry: RevocableMachineRegistry;
  onDiagnostic: (message: string) => void;
  onPass?: (pass: GatewayCleanupPass) => Promise<void>;
  pause?: GatewayPause;
}>;

/** The sidecar's key coordinator, or undefined where this plane has no gateway or no machine uplink. */
export function composeGatewayKeys(options: GatewayKeyComposition): GatewayKeyCoordinator | undefined {
  if (options.gatewayNodeId === undefined || !options.uplinkConfigured || !options.fleetStateReadable) return undefined;
  return new GatewayKeyCoordinator({
    gatewayNodeId: options.gatewayNodeId,
    balancers: options.balancers,
    dispatch: async (nodeId, action, payload) => await dispatchGatewayKeyAction(options.authority(), options.uplink(), nodeId, action, payload),
    admittedNodeIds: () => admittedNodeIds(options.registry),
    admissionSnapshot: () => {
      const snapshot = options.registry.snapshot;
      return snapshot.generation === 0 ? undefined : { generation: snapshot.generation, admitted: snapshot.admitted.map((entry) => entry.nodeId) };
    },
    isReady: (nodeId) => options.authority().controlReadiness(nodeId).acknowledgedFence !== undefined,
    timer: {
      setTimeout: (callback, delayMilliseconds) => setTimeout(callback, delayMilliseconds),
      clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
      now: () => performance.now(),
    },
    onDiagnostic: options.onDiagnostic,
    ...(options.pause === undefined ? {} : { pause: options.pause, actionMilliseconds: GATEWAY_KEY_ACTION_DEADLINE_MILLISECONDS }),
    ...(options.onPass === undefined ? {} : { onPass: options.onPass }),
  });
}

/** Wakes the coordinator whenever a machine acknowledges its fence; returns the unsubscribe. */
export function watchGatewayKeyReadiness(authority: MachineAuthorityRegistry, keys: GatewayKeyCoordinator | undefined): () => void {
  if (keys === undefined) return () => undefined;
  return authority.onFenceAcknowledged(() => keys.machineReady());
}
