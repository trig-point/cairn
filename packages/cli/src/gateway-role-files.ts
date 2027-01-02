import { chmod, lstat, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { configSchema, MODEL_BALANCER_IDS, resolveConfigFilePath, withSystemHome, type CairnConfigInput, type ModelBalancerId } from "@cairn/contract/config";
import { ConfigFileExistsError, ConfigPublicationError, confirmConfigFileSurvives, readConfigFileSnapshot, writeConfigFileAtomically, type ConfigFileSnapshot, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { gatewayRolePlanSchema, gatewayRoleSavedPath, type GatewayRoleMove } from "@cairn/contract/gateway-move-state";
import { readHostFile, UnreadableHostFile } from "@cairn/contract/host-record";
import { resolveHostInstallPaths, resolveSetupAnswersPath } from "@cairn/contract/install-config";
import { fleetGatewayCaPath, fleetGatewayChangePath, fleetModeRecordPath, readFleetModeRecord, readGatewayCaFile, validatedGatewayCa } from "@cairn/sidecar/registry-install";
import { codexLoginPaths } from "./codex-lb-logins.ts";
import { gatewayClientPorts, memberGatewayBlock } from "./fleet-model-gateway.ts";
import { digest, readInstallRecord } from "./host-install-record.ts";
import type { InstallRecord } from "./install-shared-types.ts";
import { parseEffectiveMemberConfigText, renderMemberConfig } from "./member-config-render.ts";
import { carryingCreated, CODEX_SIGN_IN_OWED, GATEWAY_LOGIN_COMMAND, gatewayMoveKind, gatewayMoveOpen, mergedResources, resourcesBeyond, type ModelGatewayResourceRecord, type UpdatableGatewayKind } from "./model-gateway-record.ts";
import { teamClaudeCaPath } from "./model-gateway-install.ts";
import { readOptionalText } from "./optional-text.ts";
import { parseSetupAnswers } from "./setup-answer-schema.ts";
import { setupSelectionPath } from "./setup-selection.ts";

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
export type GatewayRolePlan = Readonly<ReturnType<typeof gatewayRolePlanSchema.parse>>;
type Refused = Readonly<{ status: "refused"; reason: string; openUpdate?: UpdatableGatewayKind }>;

export class RoleRefusal extends Error {
  public readonly openUpdate?: UpdatableGatewayKind;
  public constructor(message: string, options?: ErrorOptions & Readonly<{ openUpdate?: UpdatableGatewayKind }>) {
    super(message, options);
    if (options?.openUpdate !== undefined) this.openUpdate = options.openUpdate;
  }
}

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

/** Plans one machine's new bytes and checks each file with its own reader. Writes nothing. */
export async function planGatewayRoleChange(request: GatewayRoleRequest): Promise<Readonly<{ status: "planned"; plan: GatewayRolePlan }> | Refused> {
  try {
    const savedPath = gatewayRoleSavedPath(request.environment);
    const saved = await readRoleBackup(savedPath, request.move);
    if (saved !== undefined) return { status: "planned", plan: saved };
    const planning = await startPlanning({ ...request, environment: withSystemHome(request.environment) });
    await planConfig(planning);
    await planAnswers(planning);
    await planSelection(planning);
    await planRecord(planning);
    await planFleetMode(planning);
    await planCertificates(planning);
    return { status: "planned", plan: { move: request.move, savedPath, files: planning.files } };
  } catch (error) {
    if (error instanceof RoleRefusal) return { status: "refused", reason: error.message, ...(error.openUpdate === undefined ? {} : { openUpdate: error.openUpdate }) };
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
  if (modelGateway?.move !== undefined) {
    const kind = gatewayMoveKind(modelGateway.move);
    throw new RoleRefusal(gatewayMoveOpen(kind).message, { openUpdate: kind });
  }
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

async function readRoleBackup(path: string, move: GatewayRoleMove): Promise<GatewayRolePlan | undefined> {
  const saved = await readHostFile(path, gatewayRolePlanSchema);
  if (saved === undefined) return undefined;
  if (saved.savedPath !== path || !isDeepStrictEqual(saved.move, move)) throw new RoleRefusal("Another gateway change is saved here; undo first.");
  return saved;
}

export async function readGatewayRolePlan(environment: NodeJS.ProcessEnv): Promise<GatewayRolePlan | undefined> {
  const path = gatewayRoleSavedPath(environment);
  const saved = await readHostFile(path, gatewayRolePlanSchema).catch((error: unknown) => {
    if (!(error instanceof UnreadableHostFile)) throw error;
    throw new RoleRefusal(`Could not read the gateway role plan at ${path}. Deleting that file clears the plan and leaves the role files as they are.`, { cause: error });
  });
  need(saved === undefined || saved.savedPath === path, "The gateway role backup path is not local.");
  return saved;
}

async function checkRoleFilePaths(environment: NodeJS.ProcessEnv, files: readonly GatewayRoleFile[]): Promise<void> {
  const configPath = resolveConfigFilePath(environment);
  const configFile = files.find(({ path }) => path === configPath);
  const text = configFile === undefined ? await readRoleFile(configPath) : configFile.before;
  if (text === null) throw new RoleRefusal("Cairn is not installed here.");
  const config = configSchema.parse(JSON.parse(parseEffectiveMemberConfigText(text, configPath)));
  const { cairnState, recordPath } = resolveHostInstallPaths(environment, config.daemon.nodeId);
  const allowed = new Set([configPath, recordPath, resolveSetupAnswersPath(environment), setupSelectionPath(environment),
    fleetGatewayCaPath(cairnState), teamClaudeCaPath(cairnState)]);
  if (config.connector !== undefined) {
    const fleetMode = fleetModeRecordPath(config.connector.paths.stateRoot);
    allowed.add(fleetMode);
    allowed.add(fleetGatewayChangePath(fleetMode));
  }
  for (const { path } of files) {
    if (!allowed.has(path)) throw new RoleRefusal(`${path} is not a local gateway role file.`);
  }
}

async function readRoleFile(path: string): Promise<string | null> {
  try {
    if (!(await lstat(path)).isFile()) throw new RoleRefusal(`${path} is not a regular file.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return await readOptionalText(path) ?? null;
}

// Service restart reconciles service definitions and tracks pending and shared task-host restarts.
const restartFields = ["services", "pendingRestarts", "taskHostRestarts"] as const satisfies readonly (keyof InstallRecord)[];

function splitInstallRecord(text: string, path: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw new RoleRefusal(`${path} is not an install record.`);
    throw error;
  }
  need(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed), `${path} is not an install record.`);
  const record = parsed as Record<string, unknown>;
  const role = { ...record };
  const services = new Map<string, unknown>();
  for (const key of restartFields) {
    if (Object.hasOwn(role, key)) services.set(key, role[key]);
    delete role[key];
  }
  return { record, role, services };
}

export function gatewayRoleErrorKind(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && /^(?:E[A-Z0-9]+|ERR_[A-Z0-9_]+)$/u.test(code) ? code
    : error instanceof Error ? error.constructor.name : typeof error;
}

type RoleFileSide = "before" | "after";

async function roleFileChange(file: GatewayRoleFile, recordPath: string, toward: RoleFileSide, accept: RoleFileSide | "either", writes: ConfigWriteOperations) {
  const { path } = file;
  const { baseline, text } = await readConfigFileSnapshot(path, undefined, writes).catch((error: unknown) => {
    const reason = error instanceof Error && error.message === `Config target is not a regular file: ${path}`
      ? `${path} is not a regular file.` : `Could not check ${path} (${gatewayRoleErrorKind(error)}).`;
    throw new RoleRefusal(reason, { cause: error });
  });
  const current = text ?? null;
  const wanted = file[toward];
  if (path === recordPath && current !== null && file.before !== null && file.after !== null && wanted !== null) {
    const currentRecord = splitInstallRecord(current, path);
    const wantedRecord = splitInstallRecord(wanted, path);
    const matches = (side: RoleFileSide) => isDeepStrictEqual(currentRecord.role, splitInstallRecord(file[side]!, path).role);
    const accepted = accept === "either" ? matches("before") || matches("after") : matches(accept);
    if (accepted) {
      if (isDeepStrictEqual(currentRecord.services, wantedRecord.services)) return { baseline, current, wanted };
      for (const key of restartFields) {
        if (currentRecord.services.has(key)) wantedRecord.record[key] = currentRecord.services.get(key);
        else delete wantedRecord.record[key];
      }
      return { baseline, current, wanted: `${JSON.stringify(wantedRecord.record, null, 2)}\n` };
    }
  } else if (accept === "either" ? current === file.before || current === file.after : current === file[accept]) {
    return { baseline, current, wanted };
  }
  throw new RoleRefusal(`${path} changed after the check.`);
}

function roleRecordPath(environment: NodeJS.ProcessEnv): string {
  return resolveHostInstallPaths(withSystemHome(environment), "").recordPath;
}

/** Applies a local file plan while the caller holds the install lock. */
export async function applyGatewayRoleFiles(plan: GatewayRolePlan, platform: NodeJS.Platform, environment: NodeJS.ProcessEnv,
  writes: ConfigWriteOperations): Promise<Readonly<{ status: "written" }> | Refused> {
  try {
    const { savedPath, move } = plan;
    if (savedPath !== gatewayRoleSavedPath(environment)) throw new RoleRefusal("The gateway role backup path is not local.");
    const saved = await readRoleBackup(savedPath, move);
    need(saved?.rollback === undefined, "The gateway move is going back.");
    const files = saved?.files ?? plan.files;
    await checkRoleFilePaths(withSystemHome(environment), files);
    const recordPath = roleRecordPath(environment);
    const accept = saved === undefined ? "before" : "either";
    for (const file of files) await roleFileChange(file, recordPath, "after", accept, writes);
    if (saved === undefined) {
      const backup = gatewayRolePlanSchema.parse(plan);
      await writeConfigFileAtomically(savedPath, `${JSON.stringify(backup)}\n`, { replaceExisting: false }, writes);
    }
    await confirmConfigFileSurvives(savedPath, writes);
    if (!isDeepStrictEqual(await readRoleBackup(savedPath, move), saved ?? plan)) throw new Error("Gateway role backup did not read back as written.");
    for (const file of files) {
      const change = await roleFileChange(file, recordPath, "after", accept, writes);
      await put(file.path, change, file.mode, platform, writes);
    }
    return { status: "written" };
  } catch (error) {
    if (error instanceof RoleRefusal) return { status: "refused", reason: error.message, ...(error.openUpdate === undefined ? {} : { openUpdate: error.openUpdate }) };
    throw error;
  }
}

/** Restores the saved files under the caller's install lock, leaving the restart pending. */
export async function undoGatewayRoleFiles(environment: NodeJS.ProcessEnv, move: GatewayRoleMove, platform: NodeJS.Platform,
  writes: ConfigWriteOperations, scope: "current" | "older" = "current", beforeRestore?: () => Promise<void>): Promise<Readonly<{ status: "restart-pending" | "restarted" | "nothing-saved" }>> {
  const savedPath = gatewayRoleSavedPath(environment);
  const saved = await readRoleBackup(savedPath, move);
  if (saved === undefined) {
    await confirmExistingParent(savedPath, writes);
    return { status: "nothing-saved" };
  }
  await confirmConfigFileSurvives(savedPath, writes);
  checkOlderRollback(saved, scope);
  if (saved.rollback === "restarted") { await beforeRestore?.(); return { status: saved.rollback }; }
  if (saved.rollback === "restart-pending" && beforeRestore === undefined) return { status: saved.rollback };
  await checkRoleFilePaths(withSystemHome(environment), saved.files);
  const recordPath = roleRecordPath(environment);
  for (const file of saved.files) await roleFileChange(file, recordPath, "before", saved.rollback === undefined ? "either" : "before", writes);
  await beforeRestore?.();
  if (saved.rollback === "restart-pending") return { status: saved.rollback };
  for (const file of saved.files) {
    const change = await roleFileChange(file, recordPath, "before", "either", writes);
    await put(file.path, change, file.mode, platform, writes);
  }
  await saveRollback({ ...saved, rollback: "restart-pending" }, writes);
  return { status: "restart-pending" };
}

async function saveRollback(plan: GatewayRolePlan, operations: ConfigWriteOperations | undefined): Promise<void> {
  await writeConfigFileAtomically(plan.savedPath, `${JSON.stringify(plan)}\n`, { replaceExisting: true, flushFolder: true }, operations);
  need(isDeepStrictEqual(await readRoleBackup(plan.savedPath, plan.move), plan), "The gateway role backup did not read back.");
}

/** Records a confirmed restart under the caller's install lock. */
export async function confirmGatewayRoleRollback(environment: NodeJS.ProcessEnv, move: GatewayRoleMove,
  operations: ConfigWriteOperations, scope: "current" | "older" = "current"): Promise<"restarted" | "nothing-saved"> {
  const savedPath = gatewayRoleSavedPath(environment);
  const saved = await readRoleBackup(savedPath, move);
  if (saved === undefined) return "nothing-saved";
  checkOlderRollback(saved, scope);
  need(saved.rollback !== undefined, "No gateway role restart is pending.");
  await confirmConfigFileSurvives(savedPath, operations);
  if (saved.rollback === "restart-pending") await saveRollback({ ...saved, rollback: "restarted" }, operations);
  return "restarted";
}

function checkOlderRollback(saved: GatewayRolePlan, scope: "current" | "older"): void {
  if (scope === "current" || saved.rollback === "restarted") return;
  throw new RoleRefusal(saved.rollback === undefined ? "A newer gateway move owns the role files and the earlier rollback never started."
    : "A newer gateway move owns the role files and the earlier rollback restart was never confirmed.");
}

/** Drops the backup under the caller's install lock once the move or rollback has finished. */
export async function forgetGatewayRoleChange(environment: NodeJS.ProcessEnv, move: GatewayRoleMove, outcome: "done" | "went-back",
  operations: ConfigWriteOperations, scope: "current" | "older" = "current", archive = false): Promise<string | undefined> {
  const savedPath = gatewayRoleSavedPath(environment);
  const saved = await readRoleBackup(savedPath, move);
  const archived = archive && saved !== undefined ? `${savedPath}.${move.number}` : undefined;
  if (saved !== undefined) {
    if (outcome === "went-back") checkOlderRollback(saved, scope);
    need(outcome === "done" ? saved.rollback === undefined : saved.rollback === "restarted", "The gateway role move is unfinished.");
    if (archived !== undefined) await writeConfigFileAtomically(archived, `${JSON.stringify(saved)}\n`, { replaceExisting: false, flushFolder: true }, operations)
      .catch(async (error: unknown) => {
        if ((error instanceof ConfigFileExistsError || gatewayRoleErrorKind(error) === "EEXIST") && isDeepStrictEqual(saved, await readHostFile(archived, gatewayRolePlanSchema))) return confirmConfigFileSurvives(archived, operations);
        throw error;
      }).catch((cause: unknown) =>
        Promise.reject(new RoleRefusal(`Could not archive the gateway role plan at ${archived} (${gatewayRoleErrorKind(cause)}).`, { cause })));
    await remove(savedPath);
  }
  await confirmExistingParent(savedPath, operations);
  return archived;
}

/** Removes only the rollback backup, after the caller checks its terminal record. */
export async function discardGatewayRolePlan(environment: NodeJS.ProcessEnv, move: GatewayRoleMove, operations: ConfigWriteOperations, beforeDiscard: () => Promise<void>) {
  const path = gatewayRoleSavedPath(environment);
  const saved = await readRoleBackup(path, move);
  if (saved === undefined) return [];
  await checkRoleFilePaths(withSystemHome(environment), saved.files);
  await beforeDiscard();
  await remove(path);
  await confirmExistingParent(path, operations);
  return saved.files.map(file => file.path);
}

async function put(path: string, { baseline, current, wanted }: Awaited<ReturnType<typeof roleFileChange>>, mode: number,
  platform: NodeJS.Platform, operations: ConfigWriteOperations): Promise<void> {
  try {
    if (wanted === null) {
      need(isDeepStrictEqual((await readConfigFileSnapshot(path, undefined, operations)).baseline, baseline), `${path} changed after the check.`);
      if (current !== null) await remove(path);
      return await confirmExistingParent(path, operations);
    }
    if (current !== wanted) await writeConfigFileAtomically(path, wanted, { replaceExisting: current !== null, baseline }, operations);
    if (platform !== "win32") await chmod(path, mode);
    await confirmConfigFileSurvives(path, operations);
  } catch (error) {
    const kind = gatewayRoleErrorKind(error);
    if (!(error instanceof RoleRefusal) && (platform === "win32" || kind === "EBUSY" || error instanceof ConfigPublicationError || error instanceof ConfigFileExistsError)) {
      throw new RoleRefusal(`Could not change ${path} (${kind}).`, { cause: error });
    }
    throw error;
  }
}

async function confirmExistingParent(path: string, operations: ConfigWriteOperations | undefined): Promise<void> {
  try { await stat(dirname(path)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await confirmConfigFileSurvives(path, operations);
}

async function remove(path: string): Promise<void> {
  try { await unlink(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
