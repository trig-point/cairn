import { MODEL_BALANCER_IDS, type ModelBalancerId } from "@cairn/contract/config";
import { gatewayKeyName, type GatewayKeyRemoval } from "@cairn/contract/fleet";
import { systemClock } from "@cairn/model-relay";
import { BalancerKeyAdmin, type BalancerKeyAdminOptions, type MachineKeySweep } from "./balancer-keys.ts";

type RemovedMachineKey = Readonly<{ name: string; proof: "refused" | "absent" }>;
type GatewayKeyRemovalState =
  | Readonly<{ state: "cleared"; removed: readonly RemovedMachineKey[]; left: readonly string[]; unnamedLeft: number }>
  | Readonly<{ state: "absent" }>
  | Readonly<{ state: "unreadable" | "unconfirmed"; reason: string; keys: readonly string[] }>;
export type AllMachineKeysRemoval = Readonly<{ complete: boolean; gateways: Readonly<Record<ModelBalancerId, GatewayKeyRemovalState>> }>;
export type RemoveAllMachineKeysOptions = Omit<BalancerKeyAdminOptions, "clock" | "keyRecords">
  & Required<Pick<BalancerKeyAdminOptions, "keyRecords">> & Readonly<{ limitMilliseconds: number; dockerHost?: string; clock?: BalancerKeyAdminOptions["clock"] }>;

export const KEYLESS_GATEWAY_REASON = "lets requests in without a key";

/**
 * Deletes every machine's key in every gateway this machine serves, so the only caller is a take-over
 * before the connector starts. The key record may be emptied only after `complete: true`, and must be
 * emptied before the connector starts.
 */
export async function removeAllMachineKeys(options: RemoveAllMachineKeysOptions): Promise<AllMachineKeysRemoval> {
  const { limitMilliseconds, clock, dockerHost, ...settings } = options;
  const sweep = await new BalancerKeyAdmin({ ...settings, clock: clock ?? systemClock }).removeAllMachineKeys(limitMilliseconds, dockerHost !== undefined);
  const gateways = {
    claude: gatewayState("claude", sweep, options),
    codex: gatewayState("codex", sweep, options),
    gemini: gatewayState("gemini", sweep, options),
  } satisfies Record<ModelBalancerId, GatewayKeyRemovalState>;
  if (sweep.expiredAt !== undefined) {
    const balancer = sweep.expiredAt;
    gateways[balancer] = { state: "unconfirmed", reason: "deadline-expired", keys: named(latestRemovals(balancer, sweep)) };
  }
  return { complete: MODEL_BALANCER_IDS.every(balancer => {
    const { state } = gateways[balancer];
    return state === "cleared" || state === "absent";
  }), gateways };
}

function gatewayState(balancer: ModelBalancerId, sweep: MachineKeySweep, options: RemoveAllMachineKeysOptions): GatewayKeyRemovalState {
  const removals = latestRemovals(balancer, sweep);
  const failed = (state: "unreadable" | "unconfirmed", reason: string, keys = named(removals)) => ({ state, reason, keys });
  if (sweep.absent.includes(balancer)) return { state: "absent" };
  const last = sweep.passes.at(-1);
  if (last?.kind !== "ok") return failed("unreadable", last?.code ?? "no time was left");
  if (balancer === "gemini") {
    // A pass that names no set of expected gateways had an unreadable install record.
    if (last.value.expected === undefined) return failed("unreadable", "install-unreadable");
    if (!last.value.expected.includes("gemini")) return failed("unreadable", "gateway-install-not-found");
  }
  if (balancer !== "gemini" && options.ports[balancer] === undefined) return failed("unreadable", "gateway-port-not-configured");
  const listing = last.value[balancer];
  if (listing?.available !== true) {
    return failed(listing?.failure === "delete-unconfirmed" ? "unconfirmed" : "unreadable", listing?.failure ?? "no answer");
  }
  const handMade = balancer === "gemini" ? undefined : sweep.left[balancer];
  if (balancer !== "gemini" && handMade === undefined) return failed("unreadable", "store-unreadable");
  if (options.dockerHost !== undefined) return failed("unconfirmed", "remote-gateway-probe-unavailable");
  if (handMade?.keyless) return failed("unconfirmed", KEYLESS_GATEWAY_REASON);
  const unproven = removals.filter((entry) => proofOf(entry) === undefined);
  if (unproven.length > 0) return failed("unconfirmed", unproven[0]!.reason ?? "key-accepted", named(unproven));
  if (handMade !== undefined && handMade.cairn.length > 0) return failed("unconfirmed", "key-present", [...handMade.cairn]);
  return {
    state: "cleared",
    removed: removals.map((entry) => ({ name: gatewayKeyName(entry.nodeId, entry.fingerprint), proof: proofOf(entry)! })),
    left: handMade?.names ?? [],
    unnamedLeft: handMade?.unnamed ?? listing.foreign?.length ?? 0,
  };
}

/** Each key's state as the last pass that looked at it saw it. */
function latestRemovals(balancer: ModelBalancerId, sweep: MachineKeySweep): readonly GatewayKeyRemoval[] {
  const removals = new Map<string, GatewayKeyRemoval>();
  for (const pass of sweep.passes) {
    if (pass.kind !== "ok") continue;
    const thisPass = new Map<string, GatewayKeyRemoval>();
    for (const removal of pass.value[balancer]?.cleanup ?? []) {
      const previous = thisPass.get(removal.fingerprint);
      if (previous === undefined || previous.reason === "raw-key-unavailable" || removal.reason !== "raw-key-unavailable") {
        thisPass.set(removal.fingerprint, removal);
      }
    }
    for (const [fingerprint, removal] of thisPass) removals.set(fingerprint, removal);
  }
  return [...removals.values()];
}

function named(removals: readonly GatewayKeyRemoval[]): string[] {
  return removals.map((entry) => gatewayKeyName(entry.nodeId, entry.fingerprint));
}

// A key with a raw copy must be refused by a request. Without one, the list read back is the only proof.
function proofOf(entry: GatewayKeyRemoval): RemovedMachineKey["proof"] | undefined {
  if (entry.storeAbsent && entry.liveRejected === true) return "refused";
  const readBack = entry.reason === "raw-key-unavailable" || entry.reason === "fingerprint-reappeared";
  return entry.storeAbsent && readBack ? "absent" : undefined;
}
