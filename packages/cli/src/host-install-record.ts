import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { SETUP_AGENT_KINDS } from "@cairn/contract";
import type { AgentWinner, ServiceApplyOptions, ServiceDefinition, ServiceInspectionOptions, ServiceInspection, ServiceManager, ServiceResult, ServiceSpec } from "@cairn/host-service";
import { enabledTaskDefinitions, LAUNCHD_SYSTEM_PATH, launchdPathStillServes, launchdPlistDifferences, launchdPriorAgents, launchdRecordedEnvironment, launchdStartMissing, servicePathLead, recordedLaunchCommand, serviceName, systemdCommandWords, validAntigravityPaths, windowsTaskAssetHealthy } from "@cairn/host-service";
import { writeConfigFileAtomically, type ConfigFileSnapshot, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { DEFAULT_CONNECTOR_RESTART_TIMEOUT_MILLISECONDS } from "@cairn/contract/config-values";
import { HOST_INSTALL_READINESS_CEILING_MILLISECONDS, MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS } from "@cairn/contract/install-config";
import { readOptionalText } from "./optional-text.ts";
import { canonicalStartedRelease } from "./release-paths.ts";
import { validAdmissionAttempts } from "./admission-record.ts";
import { retainedPath, validMemberMetadata, validMemberApplication } from "./member-install-record.ts";
import { validGatewayEngineId, validGatewayResources, validModelGatewayRecord } from "./model-gateway-record.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { installPhase, installStep, installWait, type ProgressContext } from "./install-progress.ts";
import { antigravitySetupProblem, prepareServicePairing } from "./install-antigravity.ts";
import { redactCommandText } from "./command-redaction.ts";
import { windowsHerdrChangedFields } from "./herdr-consent-text.ts";

export type { InstallRecord } from "./install-shared-types.ts";
import { keptRetryFields, type HerdrChangeCause, type InstallRecord, type RecordedService } from "./install-shared-types.ts";
export type ServiceOperation = "register" | "replace" | "start" | "skip";
export type ServicePlan = Readonly<{
  spec: ServiceSpec;
  definitions: readonly ServiceDefinition[];
  operation: ServiceOperation;
  digest: string;
  adopted: boolean;
  apply?: ServiceApplyOptions;
  antigravity?: NonNullable<ServiceInspectionOptions["antigravity"]>;
  /** Set on a Herdr plan that replaces: why, read from the inspection that chose the operation. */
  herdrCause?: HerdrChangeCause;
  herdrChangedFields?: readonly string[];
  /** The real release a service run from the release link starts from; recorded the moment it starts (CAI-5917). */
  startedRelease?: string;
  /** Set on a Herdr plan left on its recorded definition although today's render adds to it. */
  keptBack?: true;
  /** The release a restored definition started through the link, when the replace failed. */
  restartedRelease?: () => string | undefined;
  /** What the live definition changed from its record; the replace rewrites it. */
  changed?: readonly string[];
}>;

export const HERDR_ADDITION_KEPT = "Rerun with --restart-herdr to add new agents to Herdr (ends its panes).";

export function isHerdrService(name: string): boolean { return name.toLowerCase().endsWith(".herdr"); }

/** The progress word for an operation that changes a service. */
export function serviceOperationLabel(operation: Exclude<ServiceOperation, "skip">): string {
  switch (operation) {
    case "register": return "registering";
    case "replace": return "restarting";
    case "start": return "starting";
  }
}

type InspectionStatus = "absent" | "present-loaded" | "present-unloaded" | "state-unreadable" | "inspection-failed" | "unknown";

export class ServiceReplacementBlocked extends Error {}

type AppliedOperation = Exclude<ServiceOperation, "skip">;

export class HostServiceFailure extends Error {
  public readonly service: string;
  public readonly operation: AppliedOperation;
  public readonly inspection: InspectionStatus;
  public readonly diagnostic: string;

  public constructor(service: string, operation: AppliedOperation, inspection: InspectionStatus, diagnostic: string, inspectionReason = "") {
    super(`service ${service}: ${operation} failed; inspection ${inspection}${inspectionReason}; ${diagnostic}`);
    this.name = "HostServiceFailure";
    this.service = service;
    this.operation = operation;
    this.inspection = inspection;
    this.diagnostic = diagnostic;
  }
}

export class PosixReplacementFailure extends HostServiceFailure {}

export const ROLLBACK_INPUTS_UNVERIFIED = "Could not verify rollback inputs";
export const ROLLBACK_TARGET_INCOMPATIBLE = "Rollback target can't read the v2 fleet store";

type FailedService = Extract<ServiceResult, { outcome: "failed" }>;

function posixReplacementFailure(plan: ServicePlan, inspection: ServiceInspection, step: string,
  previousJob: NonNullable<FailedService["previousJob"]>, recovery: NonNullable<FailedService["recovery"]>, note = ""): PosixReplacementFailure {
  return new PosixReplacementFailure(serviceName(plan.spec.target), "replace", inspectionName(inspection),
    `${note === "" ? "" : `${note}; `}step=${step}; previousJob=${previousJob}; recovery=${recovery}`);
}

function isPosixReplacement(plan: ServicePlan): boolean {
  return plan.operation === "replace" && plan.spec.target.kind !== "windows-task";
}

export function unreadableServiceProblem(name: string, inspection: Extract<ServiceInspection, { status: "unreadable" }>): string {
  return `service unreadable ${name}: ${firstDiagnosticLine(inspection.message)}`;
}

export function recordedSystemdHerdrRoot(definitions: readonly ServiceDefinition[]): string | undefined {
  const words = systemdCommandWords(definitions);
  if (words === undefined) return undefined;
  const option = words.indexOf("--repository-root");
  if (option < 0 || option !== words.lastIndexOf("--repository-root")) return undefined;
  const root = words[option + 1];
  return root !== undefined && posix.isAbsolute(root) && !/\p{Cc}/u.test(root) ? root : undefined;
}

function firstDiagnosticLine(reason: string): string {
  return redactCommandText(reason.trim().split(/[\r\n\u2028\u2029]/u, 1)[0]!.replace(/\p{Cc}/gu, " ")).slice(0, 512);
}

function serviceFailure(target: ServiceSpec["target"], operation: AppliedOperation, inspection: ServiceInspection,
  outcome?: string): HostServiceFailure {
  const name = serviceName(target);
  const status = inspectionName(inspection);
  const fallback = "supervisor read-back did not confirm the loaded proposed definition";
  const unreadable = inspection.status === "unreadable" ? inspection.message.trim() : "";
  return new HostServiceFailure(name, operation, status, outcome ?? (unreadable || fallback));
}

export class ConnectorStartupFailure extends HostServiceFailure {
  public constructor(service: string, inspection: InspectionStatus) {
    super(service, "replace", inspection, "step=readiness; previousJob=lost; recovery=not attempted");
    this.name = "ConnectorStartupFailure";
  }
}

export function digest(text: string): string { return createHash("sha256").update(text).digest("hex"); }

export async function readInstallRecord(path: string, problems: string[], snapshot?: ConfigFileSnapshot): Promise<InstallRecord> {
  const empty: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
  const text = snapshot === undefined ? await readOptionalText(path) : snapshot.text;
  if (text === undefined) return empty;
  try {
    const raw: unknown = JSON.parse(text);
    if (!validRecord(raw)) throw new Error("invalid record");
    return withAdvisoryGatewayEngine(withAdvisoryModelRegistry(withAdvisoryTaskHostRestarts(raw)));
  } catch { problems.push(`invalid install record ${path}`); return empty; }
}

function validRecord(raw: unknown): raw is InstallRecord {
  if (!objectRecord(raw) || raw.version !== 1 || !objectRecord(raw.services)) return false;
  if (!Array.isArray(raw.pendingRestarts) || !raw.pendingRestarts.every((name: unknown) => typeof name === "string" && Object.hasOwn(raw.services as object, name))) return false;
  if (!validDigest(raw.tunnelDigest)) return false;
  if (!validAgentRegistration(raw)) return false;
  if (!validNotificationRetry(raw.notificationRetry)) return false;
  if (raw.memberApplication !== undefined && !validMemberApplication(raw.memberApplication)) return false;
  if (raw.admissions !== undefined && !validAdmissionAttempts(raw.admissions)) return false;
  if (raw.corpusSyncService !== undefined) {
    const saved = raw.corpusSyncService;
    if (!validRecordedService(saved) || saved.target.kind === "systemd-user") return false;
    if (Object.hasOwn(raw.services, serviceName(saved.target))) return false;
  }
  if (!validGatewayFields(raw)) return false;
  if (!validReleaseRoot(raw.releaseRoot)) return false;
  if (!validReleaseLink(raw.releaseLink)) return false;
  if (raw.tunnelStrayEvidence !== undefined && (raw.tunnelStrayEvidence === null || !validDefinitions(raw.tunnelStrayEvidence)
    || (raw.tunnelStrayEvidence as ServiceDefinition[]).some((definition) => definition.path.startsWith("windows-task:")))) return false;
  return validRetainedOwnership(raw) && Object.entries(raw.services).every(([name, value]) => validRecordedService(value) && serviceName(value.target) === name);
}

/** The advisory field never rejects a record: a malformed value is dropped, and only names still pending are kept. */
function withAdvisoryTaskHostRestarts(record: InstallRecord): InstallRecord {
  const value: unknown = record.taskHostRestarts;
  if (value === undefined) return record;
  const kept = Array.isArray(value) ? value.filter((name): name is string => typeof name === "string" && record.pendingRestarts.includes(name)) : [];
  if (Array.isArray(value) && kept.length === value.length && kept.length > 0) return record;
  const read: InstallRecord = { ...record, taskHostRestarts: kept };
  if (kept.length === 0) delete read.taskHostRestarts;
  return read;
}

function withAdvisoryGatewayEngine(record: InstallRecord): InstallRecord {
  const gateway = record.modelGateway;
  if (gateway?.engineId === undefined || validGatewayEngineId(gateway.engineId)) return record;
  const modelGateway = { ...gateway };
  delete modelGateway.engineId;
  return { ...record, modelGateway };
}

function withAdvisoryModelRegistry(record: InstallRecord): InstallRecord {
  if (!Object.hasOwn(record, "modelRegistry")) return record;
  if (record.member === undefined) {
    const host = { ...record };
    delete host.modelRegistry;
    return host;
  }
  const { modelRegistry } = record;
  return modelRegistry === "installed" || modelRegistry === "skipped" || modelRegistry === "pending"
    ? record : { ...record, modelRegistry: "pending" };
}

function validRetainedOwnership(raw: Record<string, unknown>): boolean {
  if (raw.member !== undefined && !validMemberMetadata(raw.member)) return false;
  const record = raw as InstallRecord;
  const { retainedAdmission, externalHerdr } = record.member ?? {};
  if (raw.retainedReplayComplete !== undefined && (raw.retainedReplayComplete !== true || retainedAdmission === undefined)) return false;
  if (raw.retainedGatewayPaths !== undefined && (retainedAdmission === undefined
    || !Array.isArray(raw.retainedGatewayPaths) || !raw.retainedGatewayPaths.every(retainedPath))) return false;
  if (retainedAdmission === undefined) return true;
  const labels = [retainedAdmission.legacyConnector.label, ...(externalHerdr === undefined ? [] : [externalHerdr.label])];
  return new Set(labels).size === labels.length && labels.every(label => !Object.hasOwn(record.services, label))
    && (record.corpusSyncService === undefined || validRecordedService(record.corpusSyncService) && !labels.includes(serviceName(record.corpusSyncService.target)));
}

function validReleaseRoot(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && (posix.isAbsolute(value) || win32.isAbsolute(value)));
}

const windowsRelease = (value: unknown): value is string => canonicalStartedRelease(value) && /^[A-Za-z]:\\/u.test(value);

/**
 * Every named release is a Windows `cairn-<40hex>` path and every flip time is exact ISO 8601. Order is not checked:
 * a clock stepped back must not refuse every later install, and retention keeps every release named from the first
 * out-of-order flip on.
 */
function validReleaseLink(value: unknown): boolean {
  if (value === undefined) return true;
  if (!objectRecord(value) || !Array.isArray(value.flips)) return false;
  if (![value.lastGood, value.intended, value.launcherPin].every((release) => release === null || windowsRelease(release))) return false;
  return value.flips.every((flip: unknown) => {
    if (!objectRecord(flip) || !windowsRelease(flip.to) || !(flip.from === null || windowsRelease(flip.from)) || typeof flip.at !== "string") return false;
    const at = Date.parse(flip.at);
    return !Number.isNaN(at) && new Date(at).toISOString() === flip.at;
  });
}

function validAgentRegistration({ agentKinds, antigravityPaths }: Record<string, unknown>): boolean {
  if (antigravityPaths != null && !validAntigravityPaths(antigravityPaths)) return false;
  return agentKinds === undefined || (Array.isArray(agentKinds) && agentKinds.length > 0
    && new Set(agentKinds).size === agentKinds.length && agentKinds.every((kind: unknown) => SETUP_AGENT_KINDS.some((allowed) => kind === allowed)));
}

function validNotificationRetry(value: unknown): boolean {
  return value === undefined || (objectRecord(value) && (value.operation === "application" || value.operation === "retirement"));
}

function validGatewayFields(raw: Record<string, unknown>): boolean {
  if (raw.modelGateway !== undefined && !validModelGatewayRecord(raw.modelGateway)) return false;
  const restore = raw.keptGatewayRestore;
  if (restore !== undefined && (raw.modelGateway === undefined || !objectRecord(restore) || typeof restore.digest !== "string"
    || !validDigest(restore.digest) || (restore.phase !== "pending" && restore.phase !== "swept")
    || (restore.retry !== undefined && (!objectRecord(restore.retry) || !Object.entries(restore.retry)
      .every(([key, value]) => keptRetryFields.some(field => field === key) && validKeptRetryValue(key, value)))))) return false;
  if (raw.movedGateways !== undefined && !validMovedGateways(raw.movedGateways)) return false;
  return raw.fleetModelGateway === undefined || raw.fleetModelGateway === "gateway" || raw.fleetModelGateway === "own-logins";
}
function validKeptRetryValue(key: string, value: unknown): boolean {
  if (key === "allowBypass" || key === "launchDaemon") return typeof value === "boolean";
  return key.endsWith("Port") ? typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535 : typeof value === "string";
}

function validMovedGateways(value: unknown): boolean {
  return Array.isArray(value) && value.every((moved: unknown) => objectRecord(moved) && validGatewayResources(moved.resources)
    && (moved.dockerHost === undefined || typeof moved.dockerHost === "string"));
}

function validRecordedService(value: unknown): value is RecordedService {
  if (!objectRecord(value) || !objectRecord(value.target) || typeof value.adopted !== "boolean" || !validDigest(value.appliedDigest)) return false;
  if (!validDefinitions(value.recorded) || !validDefinitions(value.pending)) return false;
  if (value.antigravityInvocation !== undefined && (value.target.kind !== "systemd-user" || typeof value.antigravityInvocation !== "string"
    || !/^[0-9a-f]{32}$/u.test(value.antigravityInvocation))) return false;
  if (value.startedRelease !== undefined && !canonicalStartedRelease(value.startedRelease)) return false;
  const target = value.target;
  return (target.kind === "launchd" && typeof target.label === "string")
    || (target.kind === "systemd-user" && typeof target.unitName === "string")
    || (target.kind === "windows-task" && typeof target.taskName === "string");
}

function objectRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function validDigest(value: unknown): boolean { return value === null || (typeof value === "string" && /^[0-9a-f]{64}$/u.test(value)); }
function validDefinitions(value: unknown): boolean {
  return value === null || (Array.isArray(value) && value.length > 0 && value.every((definition: unknown) => objectRecord(definition) && typeof definition.path === "string" && typeof definition.text === "string" && definition.text.length > 0));
}

export function sameDefinitions(left: readonly ServiceDefinition[] | null, right: readonly ServiceDefinition[]): boolean {
  if (left === null || left.length !== right.length) return false;
  const expected = new Map(left.map((definition) => [definition.path, definition.text]));
  return right.every((definition) => {
    const text = expected.get(definition.path);
    return text !== undefined && (text === definition.text || samePlist(definition.path, text, definition.text));
  });
}

/** A plist compares by its parsed values, so the copy plutil rewrites with sorted keys and tab indents still matches. */
function samePlist(path: string, left: string, right: string): boolean {
  return path.endsWith(".plist") && launchdPlistDifferences(left, right)?.length === 0;
}

export function savedServiceOwnsDefinitions(saved: Pick<RecordedService, "recorded" | "pending"> | null | undefined, definitions: readonly ServiceDefinition[]): boolean {
  // A supervisor rollback can leave recorded live while pending still names the replacement.
  return saved !== null && saved !== undefined && (sameDefinitions(saved.pending, definitions) || sameDefinitions(saved.recorded, definitions));
}

const RESERVED_SERVICE_NAME = /^cairn[.-]/iu;

/** The parts of a record entry the ownership rule reads. */
export type OwnershipRecord = Pick<RecordedService, "target" | "recorded" | "pending">;

/**
 * What a live service changed from its install record entry, or undefined when it is not ours. One operator
 * runs this machine, so a recorded service under the reserved name is ours whatever its live text, and the
 * upgrade rewrites the drift. The one refusal kept: a live job that launches another program, written by a
 * different install.
 */
function recordedServiceChanges(name: string, saved: OwnershipRecord | undefined, live: readonly ServiceDefinition[], loadedProgram?: string): readonly string[] | undefined {
  if (saved === undefined) return undefined;
  const kind = saved.target.kind;
  const launched = recordedLaunchCommand(live, kind);
  // launchd can keep running an executable the plist on disk no longer names, even one that matches the record.
  if (loadedProgram !== undefined && loadedProgram !== launched?.[0]) return undefined;
  if (savedServiceOwnsDefinitions(saved, live)) return [];
  if (launchdStartMissing(name, saved.pending, live) || launchdStartMissing(name, saved.recorded, live)) return ["start program"];
  const sameInstall = RESERVED_SERVICE_NAME.test(name) && launched !== undefined
    && [saved.recorded, saved.pending].some(definitions => definitions !== null && recordedLaunchCommand(definitions, kind)?.join("\0") === launched.join("\0"));
  return sameInstall ? changedParts(saved.recorded ?? saved.pending!, live) : undefined;
}

/** The plist keys that differ, nothing for a Windows task that is only stopped, else the whole definition. */
function changedParts(recorded: readonly ServiceDefinition[], live: readonly ServiceDefinition[]): readonly string[] {
  if (sameDefinitions(recorded, enabledTaskDefinitions(live))) return [];
  const plist = changedPlistFields(recorded, live);
  return plist !== undefined && plist.length > 0 ? plist : ["definition"];
}

function changedPlistFields(before: readonly ServiceDefinition[], after: readonly ServiceDefinition[]): readonly string[] | undefined {
  return before.length === 1 && after.length === 1 && before[0]!.path === after[0]!.path && before[0]!.path.endsWith(".plist")
    ? launchdPlistDifferences(before[0]!.text, after[0]!.text) : undefined;
}

/** The upgrade's ownership rule for a live service; the gateway port check uses it too, so both agree on the connector. */
export function upgradeOwnsDefinitions(name: string, saved: OwnershipRecord | undefined, live: readonly ServiceDefinition[], loadedProgram?: string): boolean {
  return recordedServiceChanges(name, saved, live, loadedProgram) !== undefined;
}

/** A supplied inspection is the caller's one read of this service; planning never inspects it again. */
export async function planService(manager: ServiceManager, proposed: ServiceSpec, configDigest: string, record: InstallRecord, overwrite: boolean, problems: string[],
  supplied?: ServiceInspection, restartHerdr = false): Promise<ServicePlan | undefined> {
  const unsupported = antigravitySetupProblem(proposed);
  if (unsupported !== undefined) { problems.push(unsupported); return undefined; }
  const spec = withRecordedHerdrPath(proposed, record);
  const rendered = await manager.render(spec);
  const name = serviceName(spec.target);
  if (rendered.status !== "rendered") {
    problems.push(spec.antigravityPaths === undefined ? rendered.message : `Antigravity: ${name}: ${rendered.message}`);
    return undefined;
  }
  if (supplied !== undefined && supplied.name !== name) {
    problems.push(`service unreadable ${name}: the inspection is for ${supplied.name}`);
    return undefined;
  }
  const inspection = supplied ?? await manager.inspect(spec.target);
  if (inspection.status === "unreadable") {
    problems.push(unreadableServiceProblem(name, inspection));
    return undefined;
  }
  const saved = record.services[name];
  if (saved !== undefined) reconcileInspection(saved, inspection);
  const changes = inspection.status === "present" ? recordedServiceChanges(name, saved, inspection.definitions, inspection.loadedProgram) : undefined;
  const owned = changes !== undefined;
  if (rendered.requiresOwnedPrior === true && inspection.status === "present" && !owned) {
    problems.push(`${name}: LaunchDaemon installation requires a recorded, owned service definition.`);
    return undefined;
  }
  const adopted = serviceAdoption(spec, inspection, saved, owned, overwrite, problems);
  if (adopted === undefined) return undefined;
  const kept = await keptHerdrPlan(manager, spec, rendered, inspection, changes, record, restartHerdr);
  if (kept !== undefined) return { ...kept, adopted };
  const pairing = prepareServicePairing(spec, rendered, inspection.status === "present" ? inspection.definitions : [], problems);
  if (pairing === undefined) return undefined;
  const unchanged = changes?.length === 0 && saved !== undefined && sameDefinitions(saved.recorded, rendered.definitions)
    && saved.appliedDigest === configDigest && !record.pendingRestarts.includes(name);
  const planned = await plannedServiceOperation(manager, spec, rendered.definitions, inspection, unchanged, pairing.antigravity, saved?.antigravityInvocation);
  if (planned === undefined) {
    problems.push(`Antigravity: ${name}: the running pair could not be verified`);
    return undefined;
  }
  const operation = isHerdrService(name) && inspection.status === "present"
    ? herdrOperation(planned, { name, inspection, owned, saved, record, definitions: rendered.definitions, configDigest,
      paired: pairing.antigravity !== undefined || pairing.apply !== undefined })
    : planned;
  return { spec: plannedConnectorSpec(spec, rendered.definitions), definitions: rendered.definitions, digest: configDigest, adopted,
    ...pairing, ...operation, ...plannedDefinitionEdits(rendered, inspection, changes, pairing.apply) };
}

// Added after the digest is taken, so carrying the recorded PATH never reads as a changed Herdr config.
function withRecordedHerdrPath(spec: ServiceSpec, record: InstallRecord): ServiceSpec {
  if (spec.target.kind !== "launchd" || !isHerdrService(spec.target.label)) return spec;
  const recorded = record.services[spec.target.label]?.recorded;
  const keptPath = recorded?.length === 1 ? launchdPriorAgents(recorded[0]!.text)?.path : undefined;
  return keptPath === undefined ? spec : { ...spec, keptPath };
}

/**
 * Replacing Herdr ends every pane, so a definition that today's render only adds to stays as recorded. The plan can
 * only skip or start; anything that would replace returns undefined and is planned from today's render.
 */
async function keptHerdrPlan(manager: ServiceManager, spec: ServiceSpec, rendered: Extract<Awaited<ReturnType<ServiceManager["render"]>>, { status: "rendered" }>,
  inspection: ServiceInspection, changes: ServicePlan["changed"], record: InstallRecord, restartHerdr: boolean): Promise<Omit<ServicePlan, "adopted"> | undefined> {
  // An empty change list means the live definition is owned and is what the record holds.
  if (spec.target.kind !== "launchd" || !isHerdrService(spec.target.label) || inspection.status !== "present") return undefined;
  const name = serviceName(spec.target);
  const saved = record.services[name];
  const definitions = saved?.recorded ?? null;
  const missing = launchdStartMissing(name, definitions, inspection.definitions);
  if (saved === undefined || (!missing && changes?.length !== 0)) return undefined;
  if (definitions?.length !== 1 || saved.appliedDigest === null || record.pendingRestarts.includes(name)
    || (!missing && !sameDefinitions(definitions, inspection.definitions))) return undefined;
  const environment = launchdRecordedEnvironment(definitions[0]!.text);
  if (environment === undefined) return undefined;
  // A start puts the folder back and leaves a running Herdr, with its terminals, alone.
  if (missing) return restartHerdr || (!inspection.running && environment.antigravityPaths !== undefined) ? undefined : { spec, definitions, digest: saved.appliedDigest, operation: "start" };
  const added = !sameDefinitions(definitions, rendered.definitions);
  if (added && (restartHerdr || !await onlyAdds(manager, spec, environment, rendered, definitions[0]!.text, record))) return undefined;
  const paths = environment.antigravityPaths;
  const antigravity = paths === undefined ? undefined : { paths, path: environment.path };
  const plan = { spec, definitions, digest: saved.appliedDigest, ...(added ? { keptBack: true as const } : {}) };
  const operation = await keptOperation(manager, spec, definitions, inspection, antigravity);
  return operation === undefined ? undefined : { ...plan, ...operation };
}

async function keptOperation(manager: ServiceManager, spec: ServiceSpec, definitions: readonly ServiceDefinition[],
  inspection: Extract<ServiceInspection, { status: "present" }>, antigravity: ServicePlan["antigravity"]): Promise<Pick<ServicePlan, "operation" | "antigravity"> | undefined> {
  if (antigravity === undefined) {
    if (inspection.loaded && inspection.running) return { operation: "skip" };
    return !inspection.running && inspection.jobHoldsProcesses !== true ? { operation: "start" } : undefined;
  }
  if (!inspection.loaded || !inspection.running) return undefined;
  return await inspectReadyPair(manager, spec, definitions, antigravity) === undefined ? undefined : { operation: "skip", antigravity };
}

/** Whether today's render differs from the recorded definition only by folders and Antigravity paths it lacks. */
async function onlyAdds(manager: ServiceManager, spec: ServiceSpec, environment: NonNullable<ServiceSpec["recordedEnvironment"]>,
  today: Extract<Awaited<ReturnType<ServiceManager["render"]>>, { status: "rendered" }>, recorded: string, record: InstallRecord): Promise<boolean> {
  const paths = environment.antigravityPaths;
  if (paths !== undefined && (paths.binary !== spec.antigravityPaths?.binary
    || paths.launcher !== undefined && paths.launcher !== spec.antigravityPaths.launcher)) return false;
  const again = await manager.render({ ...spec, recordedEnvironment: environment });
  if (again.status !== "rendered" || again.definitions.length !== 1 || again.definitions[0]!.text !== recorded) return false;
  const connector = record.services[serviceName(spec.target).replace(/herdr$/iu, "connector")]?.recorded;
  const path = today.environment?.PATH;
  return path !== undefined && launchdPathStillServes(environment.path, path, [servicePathLead(spec, (program) => posix.dirname(program)), ...LAUNCHD_SYSTEM_PATH],
    connector?.length === 1 ? launchdPriorAgents(connector[0]!.text) : undefined);
}

function plannedConnectorSpec(spec: ServiceSpec, definitions: readonly ServiceDefinition[]): ServiceSpec {
  const snapshot = spec.connectorSnapshot;
  return snapshot === undefined ? spec : { ...spec, connectorSnapshot: { ...snapshot, planned: definitions } };
}

function plannedDefinitionEdits(rendered: Extract<Awaited<ReturnType<ServiceManager["render"]>>, { status: "rendered" }>,
  inspection: ServiceInspection, changes: ServicePlan["changed"], pairedApply: ServiceApplyOptions | undefined) {
  const apply = rendered.requiresOwnedPrior === true
    ? { ...pairedApply, expectedDefinitions: inspection.status === "present" ? inspection.definitions : [] } : pairedApply;
  return { ...(changes !== undefined && changes.length > 0 ? { changed: changes } : {}), ...(apply === undefined ? {} : { apply }) };
}

type HerdrReading = Readonly<{
  name: string; inspection: Extract<ServiceInspection, { status: "present" }>; owned: boolean; saved: RecordedService | undefined;
  record: InstallRecord; definitions: readonly ServiceDefinition[]; configDigest: string; paired: boolean;
}>;

/**
 * A stopped Herdr whose live, rendered and recorded definitions and digest all match is started, never replaced. A paired
 * or guarded apply stays a replace: nothing has shown that a bare start passes its startup check.
 */
function herdrOperation(planned: Pick<ServicePlan, "operation" | "antigravity">, reading: HerdrReading): Pick<ServicePlan, "operation" | "antigravity" | "herdrCause" | "herdrChangedFields"> {
  if (planned.operation !== "replace") return planned;
  const { inspection, owned, saved, definitions, configDigest } = reading;
  // A stopped Windows task differs from its record only in the Enabled line.
  const live = enabledTaskDefinitions(inspection.definitions);
  const matching = owned && saved !== undefined && sameDefinitions(saved.recorded, definitions) && sameDefinitions(definitions, live)
    && saved.appliedDigest === configDigest;
  const healthy = windowsTaskAssetHealthy(inspection.definitions, inspection.assetHealth);
  if (matching && healthy && !inspection.running && inspection.jobHoldsProcesses !== true && !reading.paired) return { operation: "start" };
  const herdrCause = herdrChangeCause(reading, healthy);
  // The repair report describes live drift, while consent also needs fields changed by the rendered upgrade.
  const recorded = saved?.recorded ?? live;
  const herdrChangedFields = herdrCause !== "definition-changed" || saved === undefined
    ? [] : changedHerdrFields(saved, recorded, live, definitions, configDigest);
  return { ...planned, herdrCause, ...(herdrChangedFields.length > 0 ? { herdrChangedFields } : {}) };
}

function changedHerdrFields(saved: RecordedService, recorded: readonly ServiceDefinition[], live: readonly ServiceDefinition[],
  rendered: readonly ServiceDefinition[], configDigest: string): string[] {
  if (saved.target.kind === "launchd") return [...new Set([...(changedPlistFields(recorded, live) ?? []), ...(changedPlistFields(recorded, rendered) ?? [])])].sort();
  if (saved.target.kind !== "windows-task") return [];
  return [...windowsHerdrChangedFields(recorded, live, "live"), ...windowsHerdrChangedFields(recorded, rendered, "rendered"),
    ...(saved.appliedDigest === configDigest ? [] : ["appliedDigest"])];
}

/** Precedence is fixed: definition, then task host, then a pending restart, then the first observed condition. */
function herdrChangeCause({ name, inspection, owned, saved, record, definitions, configDigest }: HerdrReading, healthy: boolean): HerdrChangeCause {
  if (owned && saved !== undefined && (!sameDefinitions(saved.recorded, definitions) || saved.appliedDigest !== configDigest
    || !sameDefinitions(saved.recorded, enabledTaskDefinitions(inspection.definitions)))) return "definition-changed";
  const pending = record.pendingRestarts.includes(name);
  if (pending && record.taskHostRestarts?.includes(name) === true) return "task-host-changed";
  if (pending) return "pending-restart";
  if (!owned) return "not-owned";
  if (!inspection.loaded) return "not-loaded";
  if (!healthy) return "task-asset-unhealthy";
  if (!inspection.running) return "not-running";
  return "antigravity-unverified";
}

async function plannedServiceOperation(manager: ServiceManager, spec: ServiceSpec, definitions: readonly ServiceDefinition[],
  inspection: ServiceInspection, unchanged: boolean, antigravity: ServicePlan["antigravity"], provenInvocation?: string): Promise<Pick<ServicePlan, "operation" | "antigravity"> | undefined> {
  if (inspection.status === "absent") return { operation: "register" };
  if (inspection.status !== "present" || !unchanged || !inspection.loaded || (spec.run.kind === "always" && !inspection.running)
    || !windowsTaskAssetHealthy(inspection.definitions, inspection.assetHealth)) return { operation: "replace" };
  if (antigravity === undefined) return { operation: "skip" };
  // A live read: readiness needs the rendered PATH, which the snapshot inspection could not carry.
  const verified = await inspectReadyPair(manager, spec, definitions, antigravity, provenInvocation);
  // Replacing a kept-winner connector here would restart it on an unchecked reading.
  if (verified === undefined) return spec.connectorSnapshot === undefined ? { operation: "replace" } : undefined;
  const invocation = verified.antigravityInvocation;
  // Applying a sibling unit can erase the startup history of this verified invocation.
  return invocation === undefined ? { operation: "skip" } : { operation: "skip", antigravity: { ...antigravity, provenInvocation: invocation } };
}

export async function verifyPlannedAntigravity(manager: ServiceManager, plans: readonly ServicePlan[], record: InstallRecord, progress: ServiceProgress = {}): Promise<void> {
  if (plans.some(plan => plan.antigravity !== undefined)) {
    await installWait({ ...progress, elapsed: true }, "checking Antigravity", progress.clock ?? admissionClock,
      () => verifyAntigravityPlans(manager, plans, record));
  }
}

async function verifyAntigravityPlans(manager: ServiceManager, plans: readonly ServicePlan[], record: InstallRecord): Promise<void> {
  for (const plan of plans) {
    if (plan.antigravity === undefined) continue;
    const name = serviceName(plan.spec.target);
    try {
      const blocked = await plan.apply?.revalidate?.();
      if (blocked !== undefined) throw new Error(blocked);
      const saved = record.services[name];
      const matching = saved?.appliedDigest === plan.digest && sameDefinitions(saved.recorded, plan.definitions) ? saved : undefined;
      const invocation = plan.operation === "skip" ? plan.antigravity.provenInvocation : matching?.antigravityInvocation;
      const verified = await inspectReadyPair(manager, plan.spec, plan.definitions, plan.antigravity, invocation);
      if (verified === undefined) throw new Error("rendered PATH unconfirmed");
      if (matching !== undefined && verified.antigravityInvocation !== undefined) matching.antigravityInvocation = verified.antigravityInvocation;
    } catch (error) {
      throw new ServiceReplacementBlocked(`Antigravity: ${name}: ${firstDiagnosticLine(error instanceof Error ? error.message : String(error))}`);
    }
  }
}

async function inspectReadyPair(manager: ServiceManager, spec: ServiceSpec, definitions: readonly ServiceDefinition[],
  antigravity: NonNullable<ServicePlan["antigravity"]>, provenInvocation?: string): Promise<Extract<ServiceInspection, { status: "present" }> | undefined> {
  const state = await manager.inspect(spec.target, { antigravity: { paths: antigravity.paths, path: antigravity.path,
    ...(provenInvocation === undefined ? {} : { provenInvocation }) } });
  return state.status === "present" && state.loaded && state.running && state.antigravityReady === true
    && sameDefinitions(definitions, state.definitions) ? state : undefined;
}

function serviceAdoption(spec: ServiceSpec, inspection: ServiceInspection, saved: RecordedService | undefined, owned: boolean, overwrite: boolean, problems: string[]): boolean | undefined {
  if (inspection.status !== "present" || owned) return saved?.adopted ?? false;
  const refusal = `${saved === undefined ? "service-not-owned" : "service-modified"} ${serviceName(spec.target)} ${inspection.definitions.map((definition) => definition.path).join(",")}`;
  if (spec.target.kind === "windows-task") {
    problems.push(`${refusal}; Windows tasks with a foreign or changed definition require manual removal`);
    return undefined;
  }
  if (spec.target.kind === "systemd-user") {
    const root = serviceName(spec.target).endsWith(".herdr") ? recordedSystemdHerdrRoot(inspection.definitions) : undefined;
    const checkout = root === undefined ? "" : ` (Herdr root ${firstDiagnosticLine(root)})`;
    problems.push(`${refusal}${checkout}; a systemd user unit with a foreign or changed definition requires manual removal`);
    return undefined;
  }
  if (!overwrite) { problems.push(refusal); return undefined; }
  return true;
}

/** Writes the record as a reader will see it, so a stale advisory field never makes the bytes differ from the parsed record. */
export async function writeInstallRecord(path: string, record: InstallRecord, operations?: ConfigWriteOperations, flushFolder?: true): Promise<void> {
  await writeConfigFileAtomically(path, `${JSON.stringify(withAdvisoryGatewayEngine(withAdvisoryModelRegistry(withAdvisoryTaskHostRestarts(record))), null, 2)}\n`,
    { replaceExisting: true, ...(flushFolder === true ? { flushFolder } : {}) }, operations);
}

export function markApplicationPending(record: InstallRecord, plans: readonly ServicePlan[], heldNames: readonly string[] = []): void {
  for (const plan of plans) {
    const name = serviceName(plan.spec.target);
    switch (plan.operation) {
      // A start rewrites no definition, so it never owes a restart.
      case "skip": case "start": continue;
      case "register": case "replace":
        record.services[name] = record.services[name] ?? { target: plan.spec.target, recorded: null, pending: null, adopted: plan.adopted, appliedDigest: null };
        // A held service is recorded but not applied, so it owes no restart yet.
        if (!heldNames.includes(name) && !record.pendingRestarts.includes(name)) record.pendingRestarts.push(name);
    }
  }
}

function markSiblingsForRestart(record: InstallRecord, name: string, restartHerdr: boolean): void {
  for (const sibling of Object.keys(record.services)) {
    if (sibling === name || (!restartHerdr && isHerdrService(sibling))) continue;
    if (!record.pendingRestarts.includes(sibling)) record.pendingRestarts.push(sibling);
    if (!(record.taskHostRestarts ??= []).includes(sibling)) record.taskHostRestarts.push(sibling);
  }
}

type ServiceProgress = ProgressContext & { clock?: AdmissionClock | undefined; installRole?: "host" | "member"; restartHerdr?: boolean };

function permitsHerdrRestart(name: string, restartHerdr: boolean | undefined): boolean {
  return restartHerdr === true && isHerdrService(name);
}

/** Admission, revoke and rollback read the release from here, so it is saved before any later check can throw. */
async function saveStartedRelease(saved: RecordedService, release: string | undefined, record: InstallRecord, path: string, operations: ConfigWriteOperations | undefined): Promise<void> {
  if (release === undefined) return;
  saved.startedRelease = release;
  await writeInstallRecord(path, record, operations);
}

/** A failed disable never stopped the old process, so it still runs what it ran. */
function releaseStartedBy(result: ServiceResult, expected: "registered" | "replaced", plan: ServicePlan): string | undefined {
  if (result.outcome === expected) return plan.startedRelease;
  return result.outcome === "failed" && result.previousStarted === true && result.step !== "disable" ? plan.restartedRelease?.() : undefined;
}

export async function applyServicePlan(manager: ServiceManager, plan: ServicePlan, record: InstallRecord, path: string, operations?: ConfigWriteOperations, confirmApplication?: () => Promise<boolean>, progress: ServiceProgress = {},
  recordPlan?: (plan: ServicePlan) => Promise<void>, beforeStop?: Parameters<ServiceManager["replace"]>[1], beforeRestore?: Parameters<ServiceManager["replace"]>[3]): Promise<readonly AgentWinner[]> {
  const unsupported = antigravitySetupProblem(plan.spec);
  if (unsupported !== undefined) throw new ServiceReplacementBlocked(unsupported);
  if (plan.operation === "skip") return [];
  const shortName = serviceName(plan.spec.target).split(".").at(-1);
  installStep(progress, `${serviceOperationLabel(plan.operation)} ${shortName}`);
  const name = serviceName(plan.spec.target);
  const saved = record.services[name];
  if (saved === undefined) throw new Error(`missing install record entry ${name}`);
  if (plan.operation === "start") {
    await startServicePlan(manager, plan, record, path, operations, progress);
    return [];
  }
  warnRewrite(name, plan);
  saved.pending = plan.definitions;
  saved.adopted = plan.adopted;
  await writeInstallRecord(path, record, operations);
  await recordPlan?.(plan);
  const operation = plan.operation;
  let result;
  try {
    switch (operation) {
      case "register": result = await manager.register(plan.spec, plan.apply); break;
      case "replace": result = await manager.replace(plan.spec, beforeStop, plan.apply, beforeRestore, permitsHerdrRestart(name, progress.restartHerdr)); break;
    }
  } catch {
    const state = await inspectAfterOperation(manager, plan);
    reconcileInspection(saved, state);
    await writeInstallRecord(path, record, operations);
    throw unconfirmedServiceApplication(plan, operation, state);
  }
  requireReplacementAllowed(result);
  const expected = appliedOutcome(operation);
  await saveStartedRelease(saved, releaseStartedBy(result, expected, plan), record, path, operations);
  installPhase(progress, `inspecting ${shortName}`, result.outcome === expected ? "0" : "failed");
  const inspection = await (result.outcome === expected ? inspectApplied(manager, plan, progress) : inspectAfterOperation(manager, plan));
  if (result.outcome !== expected) {
    // A failed restoration can leave either definition loaded or on disk; inspect decides recovery.
    reconcileInspection(saved, inspection);
    await writeInstallRecord(path, record, operations);
    throw unconfirmedServiceApplication(plan, operation, inspection, result);
  }
  warnGracefulStop(name, result);
  if (inspection.status !== "present" || !loadedAsPlanned(inspection, plan)) throw unconfirmedReadback(plan, operation, inspection);
  requirePairedReadiness(plan, inspection);
  if (confirmApplication !== undefined) installPhase(progress, `confirming ${shortName}`);
  if (confirmApplication !== undefined && !(await confirmApplication())) throw new HostServiceFailure(name, operation, inspectionName(inspection), "release application did not confirm a new owned running process");
  const running = await confirmConnectorStartup(manager, plan, inspection, progress);
  // Tasks sharing a renamed-aside host file may still run its old image, so the next install restarts each.
  if ("hostAlteredAside" in result && result.hostAlteredAside !== undefined) markSiblingsForRestart(record, name, progress.restartHerdr === true);
  settleServiceApplication(saved, plan, inspection);
  if (plan.spec.run.kind === "every" || running) record.pendingRestarts = record.pendingRestarts.filter((pendingName) => pendingName !== name);
  await writeInstallRecord(path, record, operations);
  return verifiedWinners(result);
}

function appliedOutcome(operation: "register" | "replace"): "registered" | "replaced" {
  switch (operation) {
    case "register": return "registered";
    case "replace": return "replaced";
  }
}

/**
 * Starts a stopped Herdr from the definitions already on disk. It writes no pending definitions and no receipt, never
 * falls back to a replace, and keeps any pending restart unless the started service reads back running.
 */
async function startServicePlan(manager: ServiceManager, plan: ServicePlan, record: InstallRecord, path: string,
  operations: ConfigWriteOperations | undefined, progress: ServiceProgress): Promise<void> {
  const name = serviceName(plan.spec.target);
  const shortName = name.split(".").at(-1);
  let result: ServiceResult;
  try { result = await manager.start(plan.spec.target, plan.definitions); }
  catch { throw serviceFailure(plan.spec.target, "start", await inspectAfterOperation(manager, plan), "supervisor operation threw; details redacted"); }
  installPhase(progress, `inspecting ${shortName}`, result.outcome === "started" ? "0" : "failed");
  const inspection = await (result.outcome === "started" ? inspectApplied(manager, plan, progress) : inspectAfterOperation(manager, plan));
  if (result.outcome !== "started") {
    const detail = result.outcome === "failed" ? ` at ${result.step}` : result.outcome === "refused" ? ` (${result.reason})` : "";
    throw serviceFailure(plan.spec.target, "start", inspection, `supervisor outcome ${result.outcome}${detail}`);
  }
  if (inspection.status !== "present" || !loadedAsPlanned(inspection, plan)) throw serviceFailure(plan.spec.target, "start", inspection);
  if (!inspection.running || !record.pendingRestarts.includes(name)) return;
  record.pendingRestarts = record.pendingRestarts.filter((pendingName) => pendingName !== name);
  await writeInstallRecord(path, record, operations);
}

function warnRewrite(name: string, plan: ServicePlan): void {
  if (plan.changed !== undefined) process.stderr.write(`${name} differs from its record (${plan.changed.join(", ")}); rewriting it\n`);
}

// The manager returns winners only after it read them back from the loaded job.
// Progress may drop print on a terminal, so the warning goes straight to stderr.
function warnGracefulStop(name: string, result: ServiceResult): void {
  if ("gracefulStop" in result && result.gracefulStop !== undefined) process.stderr.write(`Warning: ${name}: ${result.gracefulStop}\n`);
}

function verifiedWinners(result: ServiceResult): readonly AgentWinner[] {
  return "agentWinners" in result ? result.agentWinners ?? [] : [];
}

function requirePairedReadiness(plan: ServicePlan, inspection: Extract<ServiceInspection, { status: "present" }>): void {
  if (plan.antigravity !== undefined && (!inspection.running || inspection.antigravityReady !== true)) {
    if (isPosixReplacement(plan)) throw posixReplacementFailure(plan, inspection, "readiness", "lost", "not attempted");
    throw new ServiceReplacementBlocked(`Antigravity: ${serviceName(plan.spec.target)} did not confirm the rendered PATH`);
  }
}

function settleServiceApplication(saved: RecordedService, plan: ServicePlan, inspection: Extract<ServiceInspection, { status: "present" }>): void {
  saved.recorded = inspection.definitions;
  saved.pending = null;
  saved.appliedDigest = plan.digest;
  if (inspection.antigravityInvocation === undefined) delete saved.antigravityInvocation;
  else saved.antigravityInvocation = inspection.antigravityInvocation;
}

function unconfirmedReadback(plan: ServicePlan, operation: AppliedOperation, inspection: ServiceInspection): Error {
  if (isPosixReplacement(plan)) return posixReplacementFailure(plan, inspection, "readiness", "lost", "not attempted",
    inspection.status === "unreadable" ? "could not read the service after the change" : "");
  if (plan.antigravity !== undefined) return pairedApplicationFailure(plan, inspection, "rendered PATH unconfirmed");
  return serviceFailure(plan.spec.target, operation, inspection);
}

function unconfirmedServiceApplication(plan: ServicePlan, operation: AppliedOperation, inspection: ServiceInspection, result?: ServiceResult): Error {
  const target = plan.spec.target;
  if (isPosixReplacement(plan)) return unconfirmedPosixReplacement(plan, inspection, result);
  if (result === undefined) {
    const diagnostic = "supervisor operation threw; details redacted";
    return plan.apply === undefined ? serviceFailure(target, operation, inspection, diagnostic) : pairedApplicationFailure(plan, inspection, diagnostic);
  }
  if (plan.apply !== undefined) {
    const diagnostic = "message" in result ? firstDiagnosticLine(result.message) : result.outcome;
    return pairedApplicationFailure(plan, inspection, diagnostic, result);
  }
  if (result.outcome === "failed" && result.step === "rollback") return new ServiceReplacementBlocked(result.message);
  const step = result.outcome === "failed" && ["stage", "lint", "install", "bootstrap", "bootout", "read", "delete"].includes(result.step) ? ` at ${result.step}` : "";
  return serviceFailure(target, operation, inspection, `supervisor outcome ${result.outcome}${step}`);
}

function unconfirmedPosixReplacement(plan: ServicePlan, inspection: ServiceInspection, result?: ServiceResult): PosixReplacementFailure {
  if (result === undefined) return posixReplacementFailure(plan, inspection, "replace", "lost", "failed");
  if (result.outcome !== "failed") return posixReplacementFailure(plan, inspection, "replace", "untouched", "not attempted");
  const previousJob = result.previousJob ?? "untouched";
  const recovery = result.recovery ?? (previousJob === "lost" ? "failed" : previousJob === "restored" ? "restored" : "not attempted");
  const refusal = result.step === "rollback" && (result.message === ROLLBACK_INPUTS_UNVERIFIED || result.message === ROLLBACK_TARGET_INCOMPATIBLE)
    ? result.message : result.previousRelease;
  return posixReplacementFailure(plan, inspection, result.step, previousJob, recovery, refusal);
}

function pairedApplicationFailure(plan: ServicePlan, inspection: ServiceInspection, diagnostic: string, result?: ServiceResult): Error {
  const readFailure = inspection.status === "unreadable" ? firstDiagnosticLine(inspection.message) : "";
  const recovery = result?.outcome === "failed" && result.previousJob !== undefined ? `; previousJob=${result.previousJob}` : "";
  return new ServiceReplacementBlocked(`Antigravity: ${serviceName(plan.spec.target)}: ${diagnostic}${readFailure ? `; inspection: ${readFailure}` : ""}${recovery}`);
}

function requireReplacementAllowed(result: ServiceResult): void {
  if (result.outcome === "refused" && result.reason === "replacement-blocked") throw new ServiceReplacementBlocked(result.message);
}

async function confirmConnectorStartup(manager: ServiceManager, plan: ServicePlan, inspection: Extract<ServiceInspection, { status: "present" }>, progress: ServiceProgress): Promise<boolean> {
  const target = plan.spec.target;
  if (inspection.running || plan.operation !== "replace" || target.kind !== "launchd" || plan.spec.run.kind !== "always" || !target.label.endsWith(".connector")) return inspection.running;
  // launchd can finish bootstrap before the connector starts.
  const clock = progress.clock ?? admissionClock;
  const result = await installWait({ ...progress, elapsed: true }, "waiting for connector startup", clock, () => pollServiceStartup(clock,
    progress.installRole ?? "member", () => inspectAfterOperation(manager, plan),
    (current) => current.status === "present" && loadedAsPlanned(current, plan) && current.running), (result) => result.ready);
  if (!result.ready) throw new ConnectorStartupFailure(target.label, result.observation === undefined ? "unknown" : inspectionName(result.observation));
  return true;
}

function loadedAsPlanned(inspection: Extract<ServiceInspection, { status: "present" }>, plan: ServicePlan): boolean {
  return inspection.loaded && sameDefinitions(plan.definitions, inspection.definitions) && windowsTaskAssetHealthy(inspection.definitions, inspection.assetHealth);
}

export async function waitForServiceRestart(clock: AdmissionClock, confirmed: () => Promise<boolean>): Promise<boolean> {
  return (await pollServiceStartup(clock, "sidecar", confirmed, Boolean)).ready;
}

type StartupResult<Observation> = Readonly<{ ready: boolean; observation?: Observation }>;
const SERVICE_STARTUP_POLL_MILLISECONDS = 100;

async function pollServiceStartup<Observation>(clock: AdmissionClock, scope: "sidecar" | "host" | "member",
  inspect: () => Promise<Observation>, isReady: (observation: Observation) => boolean): Promise<StartupResult<Observation>> {
  const abort = new AbortController();
  const expired = Promise.withResolvers<StartupResult<Observation>>();
  let latest: Readonly<{ value: Observation; completedAt: number }> | undefined;
  const expire = () => { abort.abort(); expired.resolve(timedOut()); };
  const started = clock.now();
  const [deadline, cancel]: readonly [number, () => void] = scope === "sidecar"
    ? [started + DEFAULT_CONNECTOR_RESTART_TIMEOUT_MILLISECONDS, clock.schedule(expire, DEFAULT_CONNECTOR_RESTART_TIMEOUT_MILLISECONDS)]
    : scope === "host"
      ? [started + HOST_INSTALL_READINESS_CEILING_MILLISECONDS, clock.schedule(expire, HOST_INSTALL_READINESS_CEILING_MILLISECONDS)]
      : [started + MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS, clock.schedule(expire, MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS)];
  function timedOut(): StartupResult<Observation> {
    // A read stalled across the deadline cannot make the last observation current.
    return latest !== undefined && deadline - latest.completedAt <= SERVICE_STARTUP_POLL_MILLISECONDS
      ? { ready: false, observation: latest.value } : { ready: false };
  }
  const poll = async (): Promise<StartupResult<Observation>> => {
    while (!abort.signal.aborted && clock.now() < deadline) {
      const value = await inspect();
      const completedAt = clock.now();
      if (abort.signal.aborted || completedAt > deadline) break;
      latest = { value, completedAt };
      if (isReady(value)) return { ready: true };
      const remaining = deadline - completedAt;
      if (remaining <= 0) break;
      await clock.wait(Math.min(SERVICE_STARTUP_POLL_MILLISECONDS, remaining), abort.signal);
    }
    return timedOut();
  };
  try { return await Promise.race([poll(), expired.promise]); }
  finally { abort.abort(); cancel(); }
}

async function inspectAfterOperation(manager: ServiceManager, plan: ServicePlan): Promise<ServiceInspection> {
  try { return await manager.inspect(plan.spec.target, plan.antigravity === undefined ? undefined : { antigravity: plan.antigravity }); }
  catch (error) {
    const preserveReason = plan.apply !== undefined || (plan.operation === "replace" && plan.spec.target.kind === "launchd");
    const message = preserveReason && error instanceof Error ? error.message : "inspection failed";
    return { status: "unreadable", name: serviceName(plan.spec.target), message };
  }
}

/** One unreadable launchctl answer says nothing about a change that worked, so it is read again until the readiness limit. */
async function inspectApplied(manager: ServiceManager, plan: ServicePlan, progress: ServiceProgress): Promise<ServiceInspection> {
  const first = await inspectAfterOperation(manager, plan);
  const settled = (reading: ServiceInspection) => reading.status !== "unreadable" || reading.definitionMismatch !== undefined;
  if (plan.spec.target.kind !== "launchd" || settled(first)) return first;
  const clock = progress.clock ?? admissionClock;
  let latest = first;
  await installWait({ ...progress, elapsed: true }, "reading the service again", clock, () => pollServiceStartup(clock, progress.installRole ?? "member", async () => {
    latest = await inspectAfterOperation(manager, plan);
    return latest;
  }, settled), ({ ready }) => ready);
  return latest;
}

function inspectionName(inspection: ServiceInspection): InspectionStatus {
  if (inspection.status === "unreadable") return inspection.message === "inspection failed" ? "inspection-failed" : "state-unreadable";
  if (inspection.status === "absent") return "absent";
  return inspection.loaded ? "present-loaded" : "present-unloaded";
}

function reconcileInspection(saved: RecordedService, inspection: ServiceInspection): void {
  if (inspection.status === "present" && saved.pending !== null && sameDefinitions(saved.pending, inspection.definitions)) {
    if (!sameDefinitions(saved.recorded, saved.pending)) delete saved.antigravityInvocation;
    saved.recorded = saved.pending;
    saved.pending = null;
  }
}
