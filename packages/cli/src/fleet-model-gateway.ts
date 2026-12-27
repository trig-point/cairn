import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DEFAULT_MODEL_BALANCER_IDS, type ModelBalancerId, type CairnConfigInput } from "@cairn/contract/config";
import { CLIPROXYAPI_HOST_PORT, CODEX_LB_HOST_PORT, DEFAULT_GATEWAY_CLIENT_PORTS, DEFAULT_MODEL_RELAY_PORT, TEAMCLAUDE_HOST_PORT } from "@cairn/contract/install-config";
import { compareRoleNumber, type RoleNumber } from "@cairn/contract/fleet";
import { fleetGatewayCaPath, knownGateways, validatedGatewayCa, type FleetModeReading, type FleetModeRecord, type FleetModelGatewayMode } from "@cairn/sidecar/registry-install";
import type { GatewayClientPorts } from "./install-shared-types.ts";
import type { FleetModelGateway } from "./admission-probe.ts";
import { teamClaudeCaPath } from "./model-gateway-install.ts";

type ModelGatewayBlock = NonNullable<NonNullable<CairnConfigInput["connector"]>["modelGateway"]>;

export const MODEL_RELAY_PORT = DEFAULT_MODEL_RELAY_PORT;
export type { GatewayClientPorts } from "./install-shared-types.ts";

export function gatewayClientPorts(block: ModelGatewayBlock | undefined): GatewayClientPorts {
  if (block?.mode !== "client") return {};
  return {
    ...(block.claude === undefined ? {} : { claude: block.claude.port }),
    ...(block.codex === undefined ? {} : { codex: block.codex.port }),
    ...(block.gemini === undefined ? {} : { gemini: block.gemini.port }),
  };
}

export function withGatewayClientPorts(block: ModelGatewayBlock | undefined, ports: GatewayClientPorts | undefined): ModelGatewayBlock | undefined {
  if (block?.mode !== "client" || ports === undefined) return block;
  return { ...block,
    ...(block.claude === undefined ? {} : { claude: { ...block.claude, port: ports.claude ?? block.claude.port } }),
    ...(block.codex === undefined ? {} : { codex: { ...block.codex, port: ports.codex ?? block.codex.port } }),
    ...(block.gemini === undefined ? {} : { gemini: { port: ports.gemini ?? block.gemini.port } }),
  };
}

/** What a host install records and writes for the whole fleet. */
export type HostFleetGateway =
  | Readonly<{ mode: "own-logins" }>
  | Readonly<{ mode: "gateway"; gatewayNodeId: string; relayHostname: string }>;

export type HostFleetGatewayRequest = Readonly<{ modelGatewayMachine?: string; relayHostname?: string; overwrite: boolean; gatewayKindsNamed?: boolean }>;

/**
 * The fleet choice for this host run. Without the gateway flags a rerun keeps what was recorded.
 * Adding a gateway to an own-logins fleet whose config holds no gateway setting replaces nothing, so it
 * needs no --overwrite (CAI-4404); any other change to a recorded choice does. A relay in a config whose
 * record names no choice is never read as either mode.
 */
export function planHostFleetGateway(request: HostFleetGatewayRequest, existing: CairnConfigInput | undefined,
  recorded: FleetModelGatewayMode | undefined, problems: string[], alreadyApplied: (asked: HostFleetGateway) => boolean = () => false): HostFleetGateway | undefined {
  const configured = configuredGateway(existing);
  if (recorded === "gateway" && configured === undefined) return completeConversion(request, problems);
  const before: HostFleetGateway | undefined = recorded === "own-logins" ? { mode: "own-logins" } : recorded === "gateway" ? configured : undefined;
  if (request.modelGatewayMachine === undefined || request.relayHostname === undefined) {
    if (before !== undefined) return before;
    if (configured !== undefined) {
      problems.push("model-gateway-unrecorded: this host's config has a model relay but no recorded fleet choice; rerun with --model-gateway-machine and --relay-hostname");
      return undefined;
    }
    return { mode: "own-logins" };
  }
  const asked: HostFleetGateway = { mode: "gateway", gatewayNodeId: request.modelGatewayMachine, relayHostname: request.relayHostname };
  const previous = before ?? configured;
  // The config is written before the record, so an add stopped between them leaves exactly the asked gateway beside an own-logins record.
  const untouched = existing?.modelRelay === undefined && existing?.tunnel.relayHostname === undefined && existing?.connector?.modelGateway === undefined;
  const adding = previous?.mode === "own-logins" && (untouched || alreadyApplied(asked));
  if (previous !== undefined && !adding && JSON.stringify(previous) !== JSON.stringify(asked) && !request.overwrite) {
    problems.push("model gateway settings require --overwrite");
  }
  return asked;
}

/** A recorded gateway whose relay never reached the config, so no saved kinds: only the full flags with --overwrite finish it. */
function completeConversion(request: HostFleetGatewayRequest, problems: string[]): HostFleetGateway | undefined {
  if (request.modelGatewayMachine === undefined || request.relayHostname === undefined || !request.overwrite || request.gatewayKindsNamed !== true) {
    problems.push("model-gateway-config-missing: the recorded gateway fleet has no relay in the config; rerun `cairn install --role host` with --model-gateway-machine, --relay-hostname, --model-gateway-kinds and --overwrite");
    return undefined;
  }
  return { mode: "gateway", gatewayNodeId: request.modelGatewayMachine, relayHostname: request.relayHostname };
}

function configuredGateway(existing: CairnConfigInput | undefined): HostFleetGateway | undefined {
  const relay = existing?.modelRelay;
  const relayHostname = existing?.tunnel.relayHostname;
  if (relay === undefined || relayHostname === undefined) return undefined;
  return { mode: "gateway", gatewayNodeId: relay.gatewayNodeId, relayHostname };
}

const NO_SUPPORTED_BALANCERS = "model-gateway-no-supported-balancers: configure Claude, Codex or Gemini.";

export type HostRelayRequest = Readonly<{ nodeId: string; relayPort?: number; gatewayClientPorts?: GatewayClientPorts; overwrite: boolean }>;

/**
 * Writes the relay, its hostname and this host's own connector route; an own-logins fleet gets none
 * of them. The relay keeps its saved port unless --relay-port names another, which needs --overwrite.
 */
export function applyHostFleetGateway(config: CairnConfigInput, fleet: HostFleetGateway, request: HostRelayRequest, cairnState: string, problems: string[], configuredBalancers: readonly ModelBalancerId[]): void {
  if (fleet.mode === "own-logins") {
    if (config.modelRelay !== undefined || config.connector?.modelGateway !== undefined) problems.push("model-gateway-own-logins-conflict: this fleet uses each machine's own logins, but the config routes models through a gateway");
    if (request.relayPort !== undefined) problems.push("--relay-port needs a gateway fleet; this fleet uses each machine's own logins");
    return;
  }
  const balancers = configuredBalancers;
  if (balancers.length === 0) { problems.push(NO_SUPPORTED_BALANCERS); return; }
  const savedPort = config.modelRelay?.port;
  if (request.relayPort !== undefined && savedPort !== undefined && savedPort !== request.relayPort && !request.overwrite) problems.push("--relay-port changes the saved relay port, which requires --overwrite");
  config.modelRelay = {
    ...config.modelRelay,
    bindHost: config.modelRelay?.bindHost ?? "127.0.0.1",
    port: request.relayPort ?? savedPort ?? MODEL_RELAY_PORT,
    gatewayNodeId: fleet.gatewayNodeId,
    balancers: [...balancers],
  };
  config.tunnel.relayHostname = fleet.relayHostname;
  if (config.connector === undefined) return;
  const relayUrl = `wss://${fleet.relayHostname}`;
  const ports = { ...gatewayClientPorts(config.connector.modelGateway), ...request.gatewayClientPorts };
  config.connector.modelGateway = fleet.gatewayNodeId === request.nodeId
    ? gatewayMachineBlock(relayUrl, cairnState, balancers, config.connector.modelGateway?.dockerHost)
    : clientBlock(relayUrl, cairnState, balancers, ports);
}

/** Whether applying `fleet` would leave this config unchanged, meaning it already holds exactly that gateway. */
export function gatewayAlreadyApplied(existing: CairnConfigInput, fleet: HostFleetGateway, request: HostRelayRequest, cairnState: string, balancers: readonly ModelBalancerId[]): boolean {
  const trial = structuredClone(existing);
  const problems: string[] = [];
  applyHostFleetGateway(trial, fleet, request, cairnState, problems, balancers);
  // Without a connector the apply skips this host's route, so equality would hide that the real run adds one.
  return problems.length === 0 && existing.connector?.modelGateway !== undefined && isDeepStrictEqual(trial, existing);
}

/** The member's next step once the host has said, or not said, how the fleet reaches models. */
export type MemberGatewayDecision =
  | Readonly<{ kind: "refuse"; reason: string }>
  /** The host predates the choice; the member keeps today's configuration. */
  | Readonly<{ kind: "keep" }>
  | Readonly<{ kind: "own-logins" }>
  | Readonly<{ kind: "gateway-machine"; relayUrl: string; balancers: readonly ModelBalancerId[]; recorded?: RoleNumber }>
  | Readonly<{ kind: "client"; relayUrl: string; gatewayNodeId: string; balancers: readonly ModelBalancerId[]; claudeCa?: string; recorded?: RoleNumber }>;

/** Why a member must not take this host's choice: the member already took a newer yes, or the same one for another machine. */
export function staleGatewayProblem(fleet: FleetModelGateway | undefined, record: FleetModeReading): string | undefined {
  if (fleet?.mode !== "gateway") return undefined;
  const known = knownGateways(record);
  const standing = compareRoleNumber(known, { machine: fleet.gatewayNodeId, number: fleet.recorded?.number });
  if (standing === "older") return `The host's gateway record is older than this machine's (${String(fleet.recorded?.number ?? "no number")}, not ${String(known?.number)}).`;
  return standing === "same-number" ? `The host names ${fleet.gatewayNodeId} under number ${String(known?.number)}, this machine ${String(known?.machine)}.` : undefined;
}

/** The decision for a member that keeps `record`: a stale host refuses before anything else is checked. */
export function decideRecordedGateway(record: FleetModeReading, fleet: FleetModelGateway | undefined, runsBalancers: boolean, nodeId: string): MemberGatewayDecision {
  const stale = staleGatewayProblem(fleet, record);
  return stale === undefined ? decideMemberGateway(fleet, runsBalancers, nodeId) : refuse(stale);
}

/** What the member's fleet mode record says once a decision is applied. */
export function fleetModeFor(gateway: Extract<MemberGatewayDecision, { kind: "own-logins" | "gateway-machine" | "client" }>, nodeId: string): FleetModeRecord {
  if (gateway.kind === "own-logins") return { mode: "own-logins" };
  const gatewayNodeId = gateway.kind === "client" ? gateway.gatewayNodeId : nodeId;
  return { mode: "gateway", gatewayNodeId, relayUrl: gateway.relayUrl,
    ...(gateway.recorded === undefined ? {} : { recorded: [{ ...gateway.recorded, machine: gatewayNodeId }] }) };
}

export function decideMemberGateway(fleet: FleetModelGateway | undefined, runsBalancers: boolean, nodeId: string): MemberGatewayDecision {
  if (fleet === undefined) return runsBalancers ? refuse("The host has not recorded a model gateway choice; rerun without --model-gateway.") : { kind: "keep" };
  if (fleet.mode === "own-logins") return runsBalancers ? refuse("This fleet uses each machine's own logins; rerun without --model-gateway.") : { kind: "own-logins" };
  if (fleet.balancersUnavailable) return refuse("Gateway agent kinds are unreadable; rerun the gateway install.");
  const balancers = fleet.balancers ?? DEFAULT_MODEL_BALANCER_IDS;
  if (balancers.length === 0) return refuse(NO_SUPPORTED_BALANCERS);
  const recorded = fleet.recorded === undefined ? {} : { recorded: fleet.recorded };
  if (fleet.gatewayNodeId === nodeId) {
    if (!runsBalancers) return refuse("This machine is the fleet's gateway machine; rerun with --model-gateway.");
    return { kind: "gateway-machine", relayUrl: fleet.relayUrl, balancers, ...recorded };
  }
  if (runsBalancers) return refuse(`The fleet's gateway machine is ${fleet.gatewayNodeId}; rerun without --model-gateway.`);
  if (!balancers.includes("claude")) return { kind: "client", relayUrl: fleet.relayUrl, gatewayNodeId: fleet.gatewayNodeId, balancers, ...recorded };
  if (fleet.claudeCa === undefined) return refuse(`${fleet.gatewayNodeId} has not reported its gateway certificate yet; rerun once it is connected.`);
  const reading = validatedGatewayCa(fleet.claudeCa);
  if (reading.kind === "refused") return refuse("The host sent an invalid gateway certificate.");
  return { kind: "client", relayUrl: fleet.relayUrl, gatewayNodeId: fleet.gatewayNodeId, claudeCa: reading.bundle, balancers, ...recorded };
}

function refuse(reason: string): MemberGatewayDecision {
  return { kind: "refuse", reason };
}

/** The member's connector route for a decision; undefined removes any route the config carried. */
export function memberGatewayBlock(decision: Extract<MemberGatewayDecision, { kind: "own-logins" | "gateway-machine" | "client" }>, cairnState: string,
  ports?: GatewayClientPorts, dockerHost?: string): ModelGatewayBlock | undefined {
  if (decision.kind === "own-logins") return undefined;
  return decision.kind === "gateway-machine" ? gatewayMachineBlock(decision.relayUrl, cairnState, decision.balancers, dockerHost) : clientBlock(decision.relayUrl, cairnState, decision.balancers, ports);
}

/** `dockerHost` is the operator's saved Docker endpoint; a rerun that dropped it would send Docker calls back to local Docker or WSL. */
function gatewayMachineBlock(relayUrl: string, cairnState: string, balancers: readonly ModelBalancerId[], dockerHost: string | undefined): ModelGatewayBlock {
  return {
    mode: "gateway", relayUrl, clientKeyPath: clientKeyPath(cairnState),
    ...(balancers.includes("claude") ? { claude: { port: TEAMCLAUDE_HOST_PORT, caCertPath: teamClaudeCaPath(cairnState) } } : {}),
    ...(balancers.includes("codex") ? { codex: { port: CODEX_LB_HOST_PORT } } : {}),
    ...(balancers.includes("gemini") ? { gemini: { port: CLIPROXYAPI_HOST_PORT } } : {}),
    ...(dockerHost === undefined ? {} : { dockerHost }),
  };
}

function clientBlock(relayUrl: string, cairnState: string, balancers: readonly ModelBalancerId[], ports?: GatewayClientPorts): ModelGatewayBlock {
  return {
    mode: "client", relayUrl, clientKeyPath: clientKeyPath(cairnState),
    ...(balancers.includes("claude") ? { claude: { port: ports?.claude ?? DEFAULT_GATEWAY_CLIENT_PORTS.claude, caCertPath: fleetGatewayCaPath(cairnState) } } : {}),
    ...(balancers.includes("codex") ? { codex: { port: ports?.codex ?? DEFAULT_GATEWAY_CLIENT_PORTS.codex } } : {}),
    ...(balancers.includes("gemini") ? { gemini: { port: ports?.gemini ?? DEFAULT_GATEWAY_CLIENT_PORTS.gemini } } : {}),
  };
}

export function clientKeyPath(cairnState: string): string {
  return join(cairnState, "model-gateway", "client-key");
}
