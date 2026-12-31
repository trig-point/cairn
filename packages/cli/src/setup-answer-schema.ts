import { validMemberId, canonicalMemberUplink } from "./member-install-config.ts";
import { SetupInputError } from "./setup-input-error.ts";
import { parseGithubRepository } from "./backup/git.ts";
import { isAbsolute } from "node:path";
import { SETUP_AGENT_KINDS } from "@cairn/contract";
import { isOperatorEmail } from "@cairn/contract/config";
import { machineNameSchema, MODEL_BALANCER_IDS, type ModelBalancerId } from "@cairn/contract/fleet";
import { scheduledReviewRepositorySchema } from "@cairn/contract/config";

import type { GatewayClientPorts } from "./fleet-model-gateway.ts";
import type { SetupAgent } from "./setup-agent-types.ts";
export interface SetupDestination {
  hostNodeId: string;
  uplinkUrl: string;
  browserOrigin?: string;
  reviewResearchHost: string;
  reviewDataHost?: string;
  corpusRepository?: string;
  modelGatewayMachine: string | null;
}
type CommonAnswers = {
  version: 1;
  nodeId: string;
  machineName?: string;
  agents: SetupAgent[];
  gatewayKinds: ModelBalancerId[];
  gatewayClientPorts?: GatewayClientPorts;
  corpus?: { authoringRoot: string; databasePath: string };
  scheduledReviewRepository?: string;
};
type CloudflareAnswers = { domain: string; browserHostname: string; uplinkHostname: string; relayHostname?: string; webhookHostname?: string; allowedEmail: string };
type LocalDestination = Pick<SetupDestination, "hostNodeId" | "reviewResearchHost"> & {
  modelGatewayMachine: null;
  uplinkUrl?: never;
  browserOrigin?: never;
  corpusRepository?: never;
  reviewDataHost?: never;
};
export type SetupAnswers = CommonAnswers & (
  | { role: "member"; hostMode?: never; destination: SetupDestination; cloudflare?: never }
  | { role: "host"; hostMode?: "web-address"; destination: SetupDestination; cloudflare?: CloudflareAnswers }
  | { role: "host"; hostMode: "local"; destination: LocalDestination; cloudflare?: never; gatewayClientPorts?: never; gatewayKinds: [] }
);
type SetupNames = Pick<NonNullable<SetupAnswers["cloudflare"]>, "browserHostname" | "uplinkHostname" | "relayHostname" | "webhookHostname">;
/** Every hostname setup routes; only the browser hostname gets an Access app, so an app on any other one conflicts. */
export function setupHostnames(names: SetupNames): string[] {
  return [names.browserHostname, names.uplinkHostname, names.relayHostname, names.webhookHostname].filter((name) => name !== undefined);
}
export function requireSetup(condition: unknown, message: string): asserts condition {
  if (!condition) throw new SetupInputError(message);
}
export function setupObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  requireSetup(value !== null && typeof value === "object" && !Array.isArray(value), "Invalid setup object.");
  requireSetup(Object.keys(value).every((key) => keys.includes(key)), "Unknown setup field.");
  return value as Record<string, unknown>;
}
function node(value: unknown): value is string { return typeof value === "string" && validMemberId(value); }
export function setupHostname(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 253 || !value.includes(".")) return false;
  try {
    const url = new URL(`https://${value}`);
    return url.host === value && url.pathname === "/" && url.username === "" && url.password === "" && url.search === "" && url.hash === ""
      && value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label));
  } catch { return false; }
}
function agents(value: unknown, empty: boolean): value is SetupAgent[] {
  return Array.isArray(value) && (empty || value.length > 0) && value.every((kind) => SETUP_AGENT_KINDS.some((allowed) => kind === allowed)) && new Set(value).size === value.length;
}
function gatewayKinds(value: unknown, empty: boolean): value is ModelBalancerId[] {
  return Array.isArray(value) && (empty || value.length > 0) && value.every((kind) => MODEL_BALANCER_IDS.some((allowed) => kind === allowed)) && new Set(value).size === value.length;
}
export function parseSetupDestination(raw: unknown): SetupDestination {
  const value = setupObject(raw, ["hostNodeId", "uplinkUrl", "browserOrigin", "reviewResearchHost", "reviewDataHost", "corpusRepository", "modelGatewayMachine", "publicationMarker"]);
  requireSetup(value.browserOrigin === undefined || setupBrowserOrigin(value.browserOrigin), "Invalid browser address.");
  requireSetup(node(value.hostNodeId) && node(value.reviewResearchHost) && (value.reviewDataHost === undefined || node(value.reviewDataHost)), "Invalid destination node.");
  requireSetup(value.modelGatewayMachine === null || node(value.modelGatewayMachine), "Invalid gateway node.");
  requireSetup(value.corpusRepository === undefined || (typeof value.corpusRepository === "string" && parseGithubRepository(value.corpusRepository) !== undefined), "Invalid corpus repository.");
  requireSetup(typeof value.uplinkUrl === "string", "Invalid uplink URL.");
  try { requireSetup(canonicalMemberUplink(value.uplinkUrl) === value.uplinkUrl, "Invalid uplink URL."); }
  catch { throw new SetupInputError("Invalid uplink URL."); }
  // Saved answers and join lines from older builds carry a publication marker, which setup no longer uses.
  const destination = { ...value };
  delete destination.publicationMarker;
  return destination as unknown as SetupDestination;
}
export function setupBrowserOrigin(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("https://") && setupHostname(value.slice("https://".length));
}
function validateHost(value: Record<string, unknown>, destination: SetupDestination): void {
  const cloud = setupObject(value.cloudflare, ["domain", "browserHostname", "uplinkHostname", "relayHostname", "webhookHostname", "allowedEmail"]);
  requireSetup(setupHostname(cloud.domain) && setupHostname(cloud.browserHostname) && setupHostname(cloud.uplinkHostname), "Invalid hostnames.");
  const names = [cloud.browserHostname, cloud.uplinkHostname];
  if (destination.modelGatewayMachine !== null) { requireSetup(setupHostname(cloud.relayHostname), "Invalid relay hostname."); names.push(cloud.relayHostname); }
  else requireSetup(cloud.relayHostname === undefined, "Relay requires a gateway.");
  if (cloud.webhookHostname !== undefined) { requireSetup(setupHostname(cloud.webhookHostname), "Invalid webhook hostname."); names.push(cloud.webhookHostname); }
  requireSetup(names.every((name) => name.endsWith(`.${cloud.domain as string}`)) && new Set(names).size === names.length, "Hostnames must be distinct subdomains.");
  requireSetup(isOperatorEmail(cloud.allowedEmail), "Invalid allowed email.");
  requireSetup(destination.hostNodeId === value.nodeId && destination.uplinkUrl === `wss://${cloud.uplinkHostname}/connector`, "Host destination does not match.");
  requireSetup(destination.browserOrigin === undefined || destination.browserOrigin === `https://${cloud.browserHostname}`, "Host destination does not match.");
  requireSetup(gatewayKinds(value.gatewayKinds, destination.modelGatewayMachine === null), "Choose gateway agent kinds.");
  if (destination.modelGatewayMachine === null) requireSetup((value.gatewayKinds as unknown[]).length === 0, "Gateway kinds require a gateway.");
}
export function retainGatewayClientPorts(answers: SetupAnswers, previous: SetupAnswers | undefined): SetupAnswers {
  return previous?.gatewayClientPorts !== undefined && previous.role === answers.role && previous.nodeId === answers.nodeId
    && previous.destination.modelGatewayMachine === answers.destination.modelGatewayMachine
    ? parseSetupAnswers({ ...answers, gatewayClientPorts: { ...previous.gatewayClientPorts, ...answers.gatewayClientPorts } }) : answers;
}

function parseLocalAnswers(value: Record<string, unknown>): SetupAnswers {
  const destination = setupObject(value.destination, ["hostNodeId", "reviewResearchHost", "modelGatewayMachine"]);
  requireSetup(destination.hostNodeId === value.nodeId && node(destination.reviewResearchHost)
    && destination.modelGatewayMachine === null, "Invalid local host destination.");
  requireSetup(value.cloudflare === undefined && value.gatewayClientPorts === undefined && value.scheduledReviewRepository === undefined
    && Array.isArray(value.gatewayKinds) && value.gatewayKinds.length === 0, "Invalid local host options.");
  return { ...value, destination } as unknown as SetupAnswers;
}

export function parseSetupAnswers(raw: unknown, print?: (line: string) => void): SetupAnswers {
  const value = setupObject(raw, ["version", "role", "hostMode", "nodeId", "machineName", "agents", "gatewayKinds", "gatewayClientPorts", "destination", "cloudflare", "corpus", "scheduledReviewRepository"]);
  requireSetup(value.version === 1 && (value.role === "host" || value.role === "member") && node(value.nodeId), "Invalid setup identity.");
  requireSetup(value.machineName === undefined || machineNameSchema.safeParse(value.machineName).success, "Invalid machine name.");
  requireSetup(agents(value.agents, false), "Choose at least one installed agent.");
  if (value.corpus !== undefined) {
    requireSetup(value.role === "host", "Corpus paths require the host role.");
    const corpus = setupObject(value.corpus, ["authoringRoot", "databasePath"]);
    for (const key of ["authoringRoot", "databasePath"]) {
      const path = corpus[key];
      requireSetup(typeof path === "string" && path.trim() === path && isAbsolute(path) && !path.includes("\0"), `Invalid corpus.${key}.`);
    }
  }
  if (value.role === "host" && value.hostMode === "local") return parseLocalAnswers(value);
  requireSetup(value.hostMode === undefined || (value.role === "host" && value.hostMode === "web-address"), "Invalid host mode.");
  const rawDestination = setupObject(value.destination, ["hostNodeId", "uplinkUrl", "browserOrigin", "reviewResearchHost", "reviewDataHost", "corpusRepository", "modelGatewayMachine", "publicationMarker"]);
  const selectedDestination = { ...rawDestination };
  if (value.role === "host" && Object.hasOwn(selectedDestination, "corpusRepository")) {
    delete selectedDestination.corpusRepository;
    print?.("Ignored corpusRepository in host answers.");
  }
  const destination = parseSetupDestination(selectedDestination);
  if (value.role === "host") validateHost(value, destination);
  else {
    requireSetup(value.cloudflare === undefined && gatewayKinds(value.gatewayKinds, true) && value.gatewayKinds.length === 0, "Member cannot set host options.");
    requireSetup(value.nodeId !== destination.hostNodeId, "Member node matches the host.");
  }
  const repository = value.scheduledReviewRepository === undefined ? undefined : scheduledReviewRepositorySchema.safeParse(value.scheduledReviewRepository);
  requireSetup(repository === undefined || value.role === "member", "Scheduled reviews require the member role.");
  requireSetup(repository === undefined || repository.success, "Invalid scheduled review repository.");
  if (value.gatewayClientPorts !== undefined) {
    const ports = setupObject(value.gatewayClientPorts, [...MODEL_BALANCER_IDS]);
    requireSetup(destination.modelGatewayMachine !== null && destination.modelGatewayMachine !== value.nodeId,
      "Gateway client ports need a gateway on another machine.");
    requireSetup(Object.values(ports).every(port => typeof port === "number" && Number.isInteger(port) && port >= 1024 && port <= 65535),
      "Gateway client ports must be integers from 1024 to 65535.");
    requireSetup(new Set(Object.values(ports)).size === Object.keys(ports).length, "Gateway client ports must differ.");
  }
  return { ...value, destination, ...(value.role === "host" ? { hostMode: "web-address" } : {}), ...(repository === undefined ? {} : { scheduledReviewRepository: repository.data }) } as unknown as SetupAnswers;
}
