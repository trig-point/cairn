import type { AgentFeedStatusMessage } from "@cairn/contract";
import type { ModelBalancerId } from "@cairn/contract/config";
import { isGatewayKeyNodeId } from "@cairn/contract/fleet";
import type { FleetModelGateway } from "./admission-probe.ts";
import { CODEX_SIGN_IN_OWED, GATEWAY_SIGN_IN_COMPLETE, isGatewayPartlyCheckedLine, validModelGatewayRecord, type ModelGatewayInstallRecord } from "./model-gateway-record.ts";
import type { SetupCheck } from "./setup-types.ts";

export const GATEWAY_KINDS_DIFFER = "Gateway agent kinds differ from setup answers.";

export interface SetupGatewaySelection {
  readonly nodeId: string;
  readonly balancers: readonly ModelBalancerId[];
}

export type SetupGatewayProbe = (balancer: ModelBalancerId, signal: AbortSignal) => Promise<SetupCheck>;

/** Undefined when the install finished without checking every kind, so setup reads the accounts itself. */
export function gatewaySignInCompletionCheck(result: { readonly exitCode: number | null; readonly lines: readonly string[] }): SetupCheck | undefined {
  if (result.exitCode === null || !Number.isInteger(result.exitCode) || result.exitCode < 0) return { state: "unknown", reason: "Cannot check gateway sign-in." };
  if (result.exitCode !== 0) return { state: "absent" };
  if (result.lines.some((line) => line.startsWith(CODEX_SIGN_IN_OWED))) return { state: "absent" };
  const completions = result.lines.filter((line) => line === GATEWAY_SIGN_IN_COMPLETE || isGatewayPartlyCheckedLine(line));
  if (completions.length === 1) return completions[0] === GATEWAY_SIGN_IN_COMPLETE ? { state: "done-and-ours" } : undefined;
  return { state: "unknown", reason: "Gateway sign-in completion was not confirmed." };
}

function sameBalancers(expected: readonly ModelBalancerId[], actual: readonly ModelBalancerId[] | undefined): boolean {
  return actual !== undefined && actual.length === expected.length && new Set(actual).size === actual.length && expected.every((kind) => actual.includes(kind));
}

function selectionProblem(selection: SetupGatewaySelection): SetupCheck | undefined {
  if (!isGatewayKeyNodeId(selection.nodeId) || selection.balancers.length === 0 || new Set(selection.balancers).size !== selection.balancers.length) return { state: "unknown", reason: "Choose the gateway machine and agent kinds." };
  return undefined;
}

async function checkSelectedBalancers(selection: SetupGatewaySelection, probe: SetupGatewayProbe, signal: AbortSignal): Promise<SetupCheck> {
  try {
    for (const balancer of selection.balancers) {
      signal.throwIfAborted();
      const reading = await probe(balancer, signal);
      signal.throwIfAborted();
      if (reading.state !== "done-and-ours") return reading;
    }
    return { state: "done-and-ours" };
  } catch {
    signal.throwIfAborted();
    return { state: "unknown", reason: "Cannot check gateway readiness." };
  }
}

export async function checkLocalSetupGateway(inputs: {
  readonly selection: SetupGatewaySelection;
  readonly installedHost: SetupCheck;
  readonly record: unknown;
  readonly inspect: (record: ModelGatewayInstallRecord, balancer: ModelBalancerId, signal: AbortSignal) => Promise<SetupCheck>;
  readonly signal: AbortSignal;
}): Promise<SetupCheck> {
  inputs.signal.throwIfAborted();
  const invalid = selectionProblem(inputs.selection);
  if (invalid !== undefined) return invalid;
  if (inputs.installedHost.state !== "done-and-ours") return inputs.installedHost;
  if (inputs.record === undefined) return { state: "absent" };
  if (!validModelGatewayRecord(inputs.record)) return { state: "unknown", reason: "Cannot read the gateway install record." };
  const record = inputs.record;
  if (record.balancers === undefined) return { state: "unknown", reason: "Gateway agent kinds are not recorded." };
  if (!sameBalancers(inputs.selection.balancers, record.balancers)) return { state: "conflicting", reason: GATEWAY_KINDS_DIFFER };
  return checkSelectedBalancers(inputs.selection, (balancer, signal) => inputs.inspect(record, balancer, signal), inputs.signal);
}

export async function checkMemberSetupGateway(inputs: {
  readonly selection: SetupGatewaySelection;
  readonly relayUrl: string;
  readonly fleet: FleetModelGateway | undefined;
  readonly feed: AgentFeedStatusMessage | undefined;
  readonly probe: SetupGatewayProbe;
  readonly signal: AbortSignal;
}): Promise<SetupCheck> {
  inputs.signal.throwIfAborted();
  const invalid = selectionProblem(inputs.selection);
  if (invalid !== undefined) return invalid;
  if (inputs.fleet === undefined) return { state: "unknown", reason: "Cannot read the fleet gateway choice." };
  const fleet = inputs.fleet;
  if (fleet.mode !== "gateway" || fleet.gatewayNodeId !== inputs.selection.nodeId || fleet.relayUrl !== inputs.relayUrl) return { state: "conflicting", reason: "The fleet gateway differs from setup answers." };
  if (fleet.balancersUnavailable || fleet.balancers === undefined) return { state: "unknown", reason: "Cannot read fleet gateway agent kinds." };
  if (!sameBalancers(inputs.selection.balancers, fleet.balancers)) return { state: "conflicting", reason: "Fleet gateway agent kinds differ from setup answers." };
  const feed = inputs.feed;
  if (feed === undefined) return { state: "absent" };
  if (feed.nodeId !== inputs.selection.nodeId) return { state: "conflicting", reason: "The gateway status belongs to another machine." };
  if (feed.status !== "feed-available") {
    return feed.unavailable === "revoked" || feed.unavailable === "version-mismatch"
      ? { state: "conflicting", reason: "Reconnect the gateway member." } : { state: "absent" };
  }
  if (feed.actionCapabilities === undefined) return { state: "unknown", reason: "Gateway capabilities have not been reported." };
  if (!feed.actionCapabilities.includes("gateway.key.issue")) return { state: "absent" };
  return checkSelectedBalancers(inputs.selection, inputs.probe, inputs.signal);
}
