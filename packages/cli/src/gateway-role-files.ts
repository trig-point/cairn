import { chmod, mkdir, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { configSchema, MODEL_BALANCER_IDS, resolveConfigFilePath, type CairnConfigInput, type ModelBalancerId } from "@cairn/contract/config";
import { writeConfigFileAtomically, type ConfigFileSnapshot, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { resolveHostInstallPaths, resolveSetupAnswersPath } from "@cairn/contract/install-config";
import { createWindowsConfigWriteOperations } from "@cairn/host-service";
import { fleetGatewayCaPath, fleetGatewayChangePath, fleetModeRecordPath, readFleetModeRecord, readGatewayCaFile, validatedGatewayCa } from "@cairn/sidecar/registry-install";
import { codexLoginPaths } from "./codex-lb-logins.ts";
import { gatewayClientPorts, memberGatewayBlock } from "./fleet-model-gateway.ts";
import { digest, readInstallRecord } from "./host-install-record.ts";
import type { InstallRecord } from "./install-shared-types.ts";
import { parseEffectiveMemberConfigText, renderMemberConfig } from "./member-config-render.ts";
import { carryingCreated, CODEX_SIGN_IN_OWED, GATEWAY_LOGIN_COMMAND, GATEWAY_MOVE_OPEN, mergedResources, resourcesBeyond, type ModelGatewayResourceRecord } from "./model-gateway-record.ts";
import { teamClaudeCaPath } from "./model-gateway-install.ts";
import { readOptionalText } from "./optional-text.ts";
import { parseSetupAnswers } from "./setup-answer-schema.ts";
import { setupSelectionPath } from "./setup-selection.ts";
import { GATEWAY_ROLE_SAVED_FILE } from "./uninstall-layout.ts";

type GatewayRoleMove = Readonly<{ from: string; to: string }>;

/** What only the caller knows about the new gateway machine; it has made the containers, stopped. */
export type NewGatewayMachine = Readonly<{
  resources: readonly ModelGatewayResourceRecord[];
  /** The old machine confirmed codex-lb's sign-in, which moved with its volume. */
  codexOnboarded: boolean;
  /** The old machine read codex-lb's usage with Cairn's logins, which move too. */
  codexReader: boolean;
  dockerHost?: string;
  codexGatewayImage?: string;
}>;

export type GatewayRoleRequest = Readonly<{
  move: GatewayRoleMove;
  environment: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** TeamClaude's public CA; the old and the new machine need it when Claude is a gateway kind. */
  claudeCa?: string;
  /** On the new machine only. */
  newGateway?: NewGatewayMachine;
}>;

/** A null text is a file that is not there. */
type GatewayRoleFile = Readonly<{ path: string; before: string | null; after: string | null; mode: number }>;
export type GatewayRolePlan = Readonly<{ move: GatewayRoleMove; savedPath: string; files: readonly GatewayRoleFile[] }>;
type Refused = Readonly<{ status: "refused"; reason: string }>;

class RoleRefusal extends Error {}

function need(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new RoleRefusal(reason);
}

type Planning = Readonly<{
  request: GatewayRoleRequest;
  nodeId: string;
  host: boolean;
  paths: ReturnType<typeof resolveHostInstallPaths>;
  config: CairnConfigInput;
  balancers: readonly ModelBalancerId[];
  stateRoot: string | undefined;
  files: GatewayRoleFile[];
}>;

/** Where this machine's saved bytes are kept until the move is over. */
function gatewayRoleSavedPath(environment: NodeJS.ProcessEnv): string {
  // The node ID is not part of this folder's path.
  return join(resolveHostInstallPaths(environment, "any").cairnState, GATEWAY_ROLE_SAVED_FILE);
}

/** Plans one machine's new bytes and checks each file with its own reader. Writes nothing. */
export async function planGatewayRoleChange(request: GatewayRoleRequest): Promise<Readonly<{ status: "planned"; plan: GatewayRolePlan }> | Refused> {
  try {
    const planning = await startPlanning(request);
    await planConfig(planning);
    await planAnswers(planning);
    await planSelection(planning);
    await planRecord(planning);
    await planFleetMode(planning);
    await planCertificates(planning);
    return { status: "planned", plan: { move: request.move, savedPath: gatewayRoleSavedPath(request.environment), files: planning.files } };
  } catch (error) {
    if (error instanceof RoleRefusal) return { status: "refused", reason: error.message };
    throw error;
  }
}

async function startPlanning(request: GatewayRoleRequest): Promise<Planning> {
  const { from, to } = request.move;
  need(from !== to, "The gateway already runs there.");
  const configPath = resolveConfigFilePath(request.environment);
  const text = await readOptionalText(configPath);
  need(text !== undefined, "Cairn is not installed here.");
  const config = JSON.parse(parseEffectiveMemberConfigText(text, configPath)) as CairnConfigInput;
  const parsed = configSchema.parse(structuredClone(config));
  const nodeId = parsed.daemon.nodeId;
  const host = config.sidecar.fleet !== undefined;
  need(host || nodeId === from || nodeId === to, "This machine has no part in the move.");
  const block = config.connector?.modelGateway;
  if (host) need(config.modelRelay?.gatewayNodeId === from, `The gateway machine is not ${from}.`);
  if (nodeId === from) need(block?.mode === "gateway", "This machine does not run the gateway.");
  if (nodeId === to) need(block?.mode === "client", "This machine is not a gateway client.");
  need((nodeId === to) === (request.newGateway !== undefined), "Only the new gateway machine takes new containers.");
  const balancers = config.modelRelay?.balancers ?? MODEL_BALANCER_IDS.filter((kind) => block?.[kind] !== undefined);
  return { request, nodeId, host, paths: resolveHostInstallPaths(request.environment, nodeId), config, balancers, stateRoot: parsed.connector?.paths.stateRoot, files: [] };
}

async function add(planning: Planning, path: string, after: string | null): Promise<void> {
  const before = await readOptionalText(path) ?? null;
  if (before === after) return;
  const mode = before === null ? (path.endsWith(".pem") ? 0o644 : 0o600) : (await stat(path)).mode & 0o777;
  planning.files.push({ path, before, after, mode });
}

async function planConfig(planning: Planning): Promise<void> {
  const { paths, request } = planning;
  const config = structuredClone(planning.config);
  const { from, to } = request.move;
  if (planning.host) {
    config.modelRelay!.gatewayNodeId = to;
    const usage = config.sidecar.providerUsage?.codex;
    if (usage?.mode === "explicit" && usage.nodeId === from) config.sidecar.providerUsage = { ...config.sidecar.providerUsage, codex: { mode: "explicit", nodeId: to } };
  }
  if (planning.nodeId === from) await becomeClient(planning, config);
  if (planning.nodeId === to) becomeGateway(planning, config);
  const prior = (await readOptionalText(paths.configPath))!;
  const after = renderMemberConfig(config, prior, paths.configPath);
  need(configSchema.safeParse(JSON.parse(parseEffectiveMemberConfigText(after, paths.configPath))).success, "The new configuration is not valid.");
  await add(planning, paths.configPath, after);
}

async function becomeClient(planning: Planning, config: CairnConfigInput): Promise<void> {
  const connector = config.connector!, block = connector.modelGateway!;
  const answers = await readOptionalText(resolveSetupAnswersPath(planning.request.environment));
  const saved = answers === undefined ? undefined : parseSetupAnswers(JSON.parse(answers)).gatewayClientPorts;
  connector.modelGateway = memberGatewayBlock({ kind: "client", relayUrl: block.relayUrl, gatewayNodeId: planning.request.move.to, balancers: planning.balancers },
    planning.paths.cairnState, { ...gatewayClientPorts(block), ...saved })!;
  delete connector.codexGatewayImage;
  delete connector.providerUsage;
}

function becomeGateway(planning: Planning, config: CairnConfigInput): void {
  const connector = config.connector!, gateway = planning.request.newGateway!;
  connector.modelGateway = memberGatewayBlock({ kind: "gateway-machine", relayUrl: connector.modelGateway!.relayUrl, balancers: planning.balancers },
    planning.paths.cairnState, undefined, gateway.dockerHost)!;
  if (gateway.codexGatewayImage !== undefined) connector.codexGatewayImage = gateway.codexGatewayImage;
  const port = connector.modelGateway.codex?.port;
  if (!gateway.codexReader || port === undefined) return;
  const logins = codexLoginPaths(planning.paths.cairnState);
  connector.providerUsage = { ...connector.providerUsage, codex: { port, guestPasswordPath: logins.guest, adminLoginPath: logins.operator } };
}

async function planAnswers(planning: Planning): Promise<void> {
  const path = resolveSetupAnswersPath(planning.request.environment);
  const text = await readOptionalText(path);
  if (text === undefined) return;
  const answers = JSON.parse(text) as { destination: { modelGatewayMachine: string | null }; gatewayClientPorts?: unknown };
  answers.destination.modelGatewayMachine = planning.request.move.to;
  if (planning.nodeId === planning.request.move.to) delete answers.gatewayClientPorts;
  parseSetupAnswers(structuredClone(answers));
  await add(planning, path, `${JSON.stringify(answers, null, 2)}\n`);
}

/** An unfinished setup choice would override the answers and bring the old gateway machine back. */
async function planSelection(planning: Planning): Promise<void> {
  await add(planning, setupSelectionPath(planning.request.environment), null);
}

async function planRecord(planning: Planning): Promise<void> {
  const { paths, request, nodeId } = planning;
  const text = await readOptionalText(paths.recordPath);
  need(text !== undefined, "This machine has no install record.");
  const record = await readCheckedRecord(paths.recordPath, text);
  if (nodeId === request.move.from) leaveGateway(planning, record);
  if (nodeId === request.move.to) takeGateway(planning, record);
  const config = planning.files.find((file) => file.path === paths.configPath)?.after;
  if (record.memberApplication !== undefined && config) {
    const effective = parseEffectiveMemberConfigText(config, paths.configPath);
    record.memberApplication = { ...record.memberApplication, configDigest: digest(effective) };
  }
  const after = `${JSON.stringify(record, null, 2)}\n`;
  if (isDeepStrictEqual(record, JSON.parse(text))) return;
  await readCheckedRecord(paths.recordPath, after);
  await add(planning, paths.recordPath, after);
}

async function readCheckedRecord(path: string, text: string): Promise<InstallRecord> {
  const problems: string[] = [];
  const record = await readInstallRecord(path, problems, { text } as ConfigFileSnapshot);
  need(problems.length === 0, problems.join("; "));
  return record;
}

/** Nothing unfinished moves along, so it has to be finished on this machine first. */
export function needFinished({ modelGateway, keptGatewayRestore }: InstallRecord, balancers: readonly ModelBalancerId[]): void {
  need(keptGatewayRestore?.phase !== "pending", "Finish the pending gateway takeover before moving gateways.");
  const unfinished = modelGateway?.unfinished ?? [], missing = Object.keys(modelGateway?.missingImages ?? {});
  need(unfinished.length === 0, `The sign-in or setup of ${unfinished.join(", ")} is not finished. Run: ${GATEWAY_LOGIN_COMMAND}`);
  need(missing.length === 0, `A gateway container is missing: ${missing.join(", ")}. Run cairn install on this machine first.`);
  // An accepted update still records one when its old container could not be removed.
  need(modelGateway?.move === undefined, GATEWAY_MOVE_OPEN);
  const owed = modelGateway !== undefined && balancers.includes("codex") && modelGateway.codexOnboarding === undefined;
  need(!owed, `${CODEX_SIGN_IN_OWED} Run: ${GATEWAY_LOGIN_COMMAND}`);
  need(modelGateway?.removingGemini !== true, "Gemini's removal is not finished. Run cairn install on this machine first.");
}

/** What the gateway recorded outlives its entry, or uninstall would know less than it did. */
function leaveGateway(planning: Planning, record: InstallRecord): void {
  needFinished(record, planning.balancers);
  if (record.modelGateway !== undefined) {
    const dockerHost = planning.config.connector?.modelGateway?.dockerHost;
    const earlier = record.movedGateways?.find((moved) => moved.dockerHost === dockerHost)?.resources ?? [];
    keepMoved(record, dockerHost, mergedResources(earlier, record.modelGateway.resources));
  }
  delete record.modelGateway;
  delete record.keptGatewayRestore;
}

function keepMoved(record: InstallRecord, dockerHost: string | undefined, resources: readonly ModelGatewayResourceRecord[]): void {
  const moved = [...record.movedGateways?.filter((other) => other.dockerHost !== dockerHost) ?? [],
    ...resources.length === 0 ? [] : [{ resources, ...(dockerHost === undefined ? {} : { dockerHost }) }]];
  if (moved.length === 0) delete record.movedGateways;
  else record.movedGateways = moved;
}

function takeGateway(planning: Planning, record: InstallRecord): void {
  const gateway = planning.request.newGateway!;
  const kept = record.movedGateways?.find((moved) => moved.dockerHost === gateway.dockerHost)?.resources ?? [];
  // A client's leftover entry has no recorded Docker address left, so it takes the arriving one.
  const earlier = mergedResources(kept, record.modelGateway?.resources ?? []);
  const codex = gateway.resources.find((resource) => resource.kind === "container" && resource.name === "codex-lb");
  const containerId = codex?.kind === "container" ? codex.containerId : undefined;
  record.modelGateway = {
    resources: carryingCreated(gateway.resources, earlier),
    balancers: planning.balancers,
    publicCaPath: teamClaudeCaPath(planning.paths.cairnState),
    ...(gateway.codexOnboarded && containerId !== undefined ? { codexOnboarding: { confirmed: true as const, containerId } } : {}),
  };
  keepMoved(record, gateway.dockerHost, resourcesBeyond(earlier, gateway.resources));
}

async function planFleetMode(planning: Planning): Promise<void> {
  const { stateRoot } = planning;
  if (stateRoot === undefined) return;
  const path = fleetModeRecordPath(stateRoot);
  const current = readFleetModeRecord(path);
  if (current.kind !== "record" || current.record.mode !== "gateway") return;
  const after = `${JSON.stringify({ ...current.record, gatewayNodeId: planning.request.move.to })}\n`;
  need(readFleetModeRecord(path, () => after).kind === "record", "The new fleet mode record is not valid.");
  // First, so that a stop in between can't let the connector's next start finish that change over this move.
  await add(planning, fleetGatewayChangePath(path), null);
  await add(planning, path, after);
}

/** No path is ever removed: a running Claude agent reads the CA from the path it was started with. */
async function planCertificates(planning: Planning): Promise<void> {
  const { request: { move, claudeCa }, nodeId, paths, balancers } = planning;
  const moving = nodeId === move.from || nodeId === move.to;
  const reading = claudeCa === undefined ? undefined : validatedGatewayCa(claudeCa);
  if (moving && balancers.includes("claude")) need(reading?.kind === "ok", "TeamClaude's certificate is missing or not valid.");
  const fleetPath = fleetGatewayCaPath(paths.cairnState);
  const stored = readGatewayCaFile(fleetPath);
  const handed = reading?.kind === "ok" ? reading.bundle : undefined;
  const bundle = handed ?? stored?.bundle;
  if (planning.host && balancers.includes("claude")) need(bundle !== undefined, "TeamClaude's certificate is missing or not valid.");
  if (bundle !== undefined && (planning.host || nodeId === move.from || stored !== undefined)) {
    const after = `# cairn-gateway-node: ${move.to}\n${bundle}`;
    need(readGatewayCaFile(fleetPath, () => after)?.gatewayNodeId === move.to, "The new certificate file is not valid.");
    await add(planning, fleetPath, after);
  }
  if (nodeId === move.to && reading?.kind === "ok") await add(planning, teamClaudeCaPath(paths.cairnState), reading.bundle);
}

/**
 * Writes the handed plan, and continues only that one after a break. The restarts then write new service digests into
 * the record, so a second apply refuses from there on: the caller journals writing and restarting as two steps.
 */
export async function applyGatewayRoleFiles(plan: GatewayRolePlan, platform: NodeJS.Platform,
  operations?: ConfigWriteOperations): Promise<Readonly<{ status: "written" }> | Refused> {
  const text = `${JSON.stringify(plan)}\n`;
  const saved = await readOptionalText(plan.savedPath);
  if (saved !== undefined && saved !== text) return { status: "refused", reason: "Another gateway change is saved here; undo first." };
  for (const file of plan.files) {
    const current = await readOptionalText(file.path) ?? null;
    if (current !== file.before && (saved === undefined || current !== file.after)) return { status: "refused", reason: `${file.path} changed after the check.` };
  }
  const writes = operations ?? (platform === "win32" ? createWindowsConfigWriteOperations() : undefined);
  if (saved === undefined) await put(plan.savedPath, text, 0o600, platform, writes);
  for (const file of plan.files) await put(file.path, file.after, file.mode, platform, writes);
  return { status: "written" };
}

/** Puts every file back, a missing one by removing it, then drops the saved bytes, which ends this try. */
export async function undoGatewayRoleFiles(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform,
  operations?: ConfigWriteOperations): Promise<Readonly<{ status: "restored" | "nothing-saved" }>> {
  const savedPath = gatewayRoleSavedPath(environment);
  const text = await readOptionalText(savedPath);
  if (text === undefined) return { status: "nothing-saved" };
  const writes = operations ?? (platform === "win32" ? createWindowsConfigWriteOperations() : undefined);
  for (const file of (JSON.parse(text) as GatewayRolePlan).files) await put(file.path, file.before, file.mode, platform, writes);
  await remove(savedPath);
  return { status: "restored" };
}

/** Drops the saved bytes once the move is over; until then this machine takes no other move. */
export async function forgetGatewayRoleChange(environment: NodeJS.ProcessEnv): Promise<void> {
  await remove(gatewayRoleSavedPath(environment));
}

async function put(path: string, text: string | null, mode: number, platform: NodeJS.Platform, operations: ConfigWriteOperations | undefined): Promise<void> {
  if (text === null) return await remove(path);
  const current = await readOptionalText(path);
  if (current === text) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeConfigFileAtomically(path, text, { replaceExisting: current !== undefined }, operations);
  if (platform !== "win32") await chmod(path, mode);
}

async function remove(path: string): Promise<void> {
  try { await unlink(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
