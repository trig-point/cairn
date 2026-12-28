import { join, posix, win32 } from "node:path";
import { agentCliExecutableFor, SETUP_AGENT_KINDS } from "@cairn/contract";
import { configSchema, type CairnConfig, type CairnConfigInput } from "@cairn/contract/config";
import { MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS } from "@cairn/contract/install-config";
import { connectorAgentKinds, headlessHerdrServiceSpec, launchdPriorAgents, priorPathLookups, resolveAgentCliInLoginShell, serviceName, verifyDarwinHerdrOwner, windowsTaskAssetHealthy,
  type AgentCliLookup, type ConnectorAgentKind, type ConnectorSnapshot, type DarwinHerdrVerificationTools, type ServiceInspection, type ServiceManager, type ServiceSpec } from "@cairn/host-service";
import { digest, isHerdrService, planService, unreadableServiceProblem, upgradeOwnsDefinitions, type ServicePlan } from "./host-install-record.ts";
import type { LegacyService } from "./install-herdr-lanes.ts";
import { checkWindowsHerdrPrincipal } from "./windows-host-principal.ts";
import type { AdmissionClock } from "./admission-probe.ts";
import { unresolvedRelayHostname, type RelayLookup } from "./relay-hostname-readiness.ts";
import type { MemberPaths } from "./member-install-materials.ts";
import type { ExternalMemberHerdr, MemberInstallRecord, ResolvedMemberContext } from "./member-install-types.ts";
import { socketPath } from "./member-install-record.ts";
import { readHerdrSocket } from "./herdr-socket.ts";
import { discoverAntigravity } from "./install-antigravity.ts";
import { NO_AGENT_CLI, openAgentLookups, recordInstalledAgentKinds, withInstalledAgentCommands } from "./installed-agent-commands.ts";
import { memberConnectorService, memberServiceTarget } from "./member-connector-service.ts";
import { yoAdapterServiceName } from "./member-yo-adapter.ts";
import { requiredAgentKinds, type SetupAgent } from "./setup-agent-types.ts";

/** Retained so reruns recognize an existing snapshot service. */
export const MEMBER_SNAPSHOT_SERVICE = "corpus-snapshot";

export { memberServiceTarget };

export function memberSnapshotServiceName(context: Pick<ResolvedMemberContext, "platform" | "servicePrefix">): string {
  return serviceName(memberServiceTarget(context, MEMBER_SNAPSHOT_SERVICE));
}

/** Set when the plan refused because a read could not answer, which a setup check reports as unknown. */
export type MemberPlanReading = { uncertain: boolean };

export async function planMemberServices(configInput: CairnConfigInput, paths: MemberPaths, context: ResolvedMemberContext, manager: ServiceManager, record: MemberInstallRecord, herdr: string, overwrite: boolean, problems: string[],
  reading?: MemberPlanReading, takeOverHerdr = false, restartHerdr = false): Promise<readonly ServicePlan[]> {
  const config = configSchema.parse(configInput);
  const target = (name: string) => memberServiceTarget(context, name);
  const agents = await memberAgentKinds(context, manager, target("connector"), record, problems, reading !== undefined);
  if (agents === "uncertain" && reading !== undefined) reading.uncertain = true;
  if (agents === "uncertain" || agents === undefined || record.agentKinds === undefined) return [];
  const { snapshot, discovered } = agents;
  const previousProblems = problems.length;
  const antigravityPaths = await discoverAntigravity(context.platform, problems, context.resolveCli, record, context.print);
  if (problems.length !== previousProblems) return [];
  const nodeProgram = context.nodeProgram ?? process.execPath;
  // A take-over plans the managed job while the old one is still verified as the owner.
  const external = takeOverHerdr ? undefined : record.member?.externalHerdr;
  const changed = await retainedOwnershipChange(config, context, manager, record);
  if (changed !== undefined) {
    problems.push(changed);
    return [];
  }
  const connector = withConnectorSnapshot(memberConnectorService(configInput, paths, context, record.agentKinds, problems, antigravityPaths), snapshot);
  const herdrSpec = external === undefined
    ? withInstalledAgentCommands(headlessHerdrServiceSpec({ target: target("herdr"), daemon: config.daemon, herdrProgram: herdr,
      nodeDirectory: (context.platform === "win32" ? win32 : posix).dirname(nodeProgram), homeDirectory: paths.home, configHome: paths.configHome, stateHome: paths.stateHome,
      ...(antigravityPaths == null ? {} : { antigravityPaths }), logPath: join(paths.logDirectory, "herdr.log") }),
    herdrAgentKinds(discovered, record))
    : undefined;
  const services = herdrSpec === undefined ? [connector] : [{ spec: herdrSpec, digest: digest(JSON.stringify(herdrSpec)) }, connector];
  const plans: ServicePlan[] = [];
  for (const { spec, digest: serviceDigest } of services) {
    const supplied = spec === connector.spec ? snapshot?.inspection : undefined;
    const plan = await planService(manager, spec, serviceDigest, record, overwrite, problems, supplied,
      // A take-over installs Herdr with today's agents, so it keeps no addition back.
      restartHerdr || takeOverHerdr);
    if (plan !== undefined) plans.push(plan);
  }
  const herdrPlan = herdrSpec === undefined ? undefined : plans.find((plan) => serviceName(plan.spec.target) === serviceName(herdrSpec.target));
  if (herdrPlan !== undefined && !takeOverHerdr) await checkHerdrPlan(config, context, manager, herdrPlan, record, problems);
  await checkPreviousMemberServices(manager, record, plans, overwrite, problems, [memberSnapshotServiceName(context), yoAdapterServiceName(context)]);
  return plans;
}

export const OLD_HERDR_NOT_RESTARTED = "The old Herdr could not be restarted";
export const INTERRUPTED_TAKE_OVER = "An earlier Herdr take-over was interrupted. Rerun with --take-over-herdr.";

export async function externalHerdrStopped(manager: ServiceManager, external: ExternalMemberHerdr): Promise<boolean> {
  const state = await manager.inspect({ kind: "launchd", label: external.label });
  return state.status === "present" && !state.running;
}

async function retainedOwnershipChange(config: CairnConfig, context: ResolvedMemberContext, manager: ServiceManager, record: MemberInstallRecord): Promise<string | undefined> {
  const external = record.member?.externalHerdr;
  const legacy = record.member?.retainedAdmission?.legacyConnector;
  if (legacy !== undefined) {
    const state = await manager.inspect({ kind: "launchd", label: legacy.label });
    if (context.platform !== "darwin" || Object.hasOwn(record.services, legacy.label)
      || state.status !== "present" || state.loaded || state.definitions[0]?.path !== legacy.plistPath) return "Legacy connector ownership changed.";
  }
  if (external !== undefined && (!await externalMemberHerdrRunning(config, manager, external, { runTool: context.runTool, runPlist: context.runHerdrPlist })
    || (await manager.inspect(memberServiceTarget(context, "herdr"))).status !== "absent" || Object.hasOwn(record.services, external.label))) {
    return await externalHerdrStopped(manager, external) ? INTERRUPTED_TAKE_OVER : "External Herdr ownership changed.";
  }
  return undefined;
}

async function checkHerdrPlan(config: CairnConfig, context: ResolvedMemberContext, manager: ServiceManager, herdrPlan: ServicePlan, record: MemberInstallRecord, problems: string[]): Promise<void> {
  if (context.platform !== "win32") {
    await inspectMemberSocket(config, manager, herdrPlan, record, problems);
    return;
  }
  problems.push(...await checkWindowsHerdrPrincipal({
    manager, herdrPlan, recordedService: record.services[serviceName(herdrPlan.spec.target)] ?? null,
    feedUrl: config.daemon.stateFeedUrl, clientUrl: config.connector?.daemon.clientSocketUrl ?? "",
    ...(context.windows?.connectPipe === undefined ? {} : { connectPipe: context.windows.connectPipe }),
  }));
}

type AgentReadContext = Pick<ResolvedMemberContext, "platform" | "resolveCli">;

/** The one reading of the connector an upgrade plans from: its inspection and each agent kind. */
type ConnectorReading = Readonly<{ inspection: Exclude<ServiceInspection, { status: "unreadable" }>; connector?: ConnectorSnapshot }>;
type MemberAgents = Readonly<{ snapshot?: ConnectorReading; discovered: readonly SetupAgent[] }>;

async function memberAgentKinds(context: ResolvedMemberContext, manager: ServiceManager, target: ServiceSpec["target"], record: MemberInstallRecord,
  problems: string[], checking: boolean): Promise<MemberAgents | "uncertain" | undefined> {
  if (context.platform !== "darwin") {
    const { uncertain } = await recordInstalledAgentKinds(record, problems, context.resolveCli, checking);
    if (uncertain) return "uncertain";
    return record.agentKinds === undefined || record.agentKinds.length === 0 ? undefined : { discovered: record.agentKinds };
  }
  const snapshot = await readConnector(context, manager, target, problems);
  if (snapshot === undefined) return "uncertain";
  const found = (status: "login" | "any") => SETUP_AGENT_KINDS.filter((kind) => snapshot.kinds.some((entry) => entry.status === "found"
    && entry.lookup.command === agentCliExecutableFor(kind) && (status === "any" || entry.via === "login")));
  const present = found("any"), kinds = requiredAgentKinds(present);
  if (present.length === 0) {
    problems.push(NO_AGENT_CLI);
    return undefined;
  }
  const open = kinds.includes("gemini") ? openAgentLookups(snapshot.login, present) : [];
  for (const lookup of open) problems.push(`Could not check ${lookup.command}: ${lookup.detail}`);
  if (open.length > 0) return "uncertain";
  record.agentKinds = kinds;
  return { snapshot, discovered: found("login") };
}

/** Undefined, with a problem, when the definition or any kind it lists cannot be read for certain. */
async function readConnector(context: AgentReadContext, manager: ServiceManager, target: ServiceSpec["target"],
  problems: string[]): Promise<ConnectorReading & Readonly<{ kinds: readonly ConnectorAgentKind[]; login: readonly AgentCliLookup[] }> | undefined> {
  const name = serviceName(target);
  const inspection = await manager.inspect(target);
  if (inspection.status === "unreadable") {
    problems.push(unreadableServiceProblem(name, inspection));
    return undefined;
  }
  const definition = inspection.status === "present" && inspection.definitions.length === 1 ? inspection.definitions[0] : undefined;
  const prior = definition === undefined ? undefined : launchdPriorAgents(definition.text);
  if (inspection.status === "present" && prior === undefined) {
    problems.push(`${name}: the current definition has no readable PATH`);
    return undefined;
  }
  const resolveCli = context.resolveCli ?? resolveAgentCliInLoginShell;
  const login = await Promise.all(SETUP_AGENT_KINDS.map((kind) => resolveCli(agentCliExecutableFor(kind))));
  const kinds = connectorAgentKinds(login, prior, prior === undefined ? [] : priorPathLookups(prior, login));
  for (const kind of kinds) if (kind.status === "unknown") problems.push(`Could not check ${kind.command}: ${kind.detail}`);
  if (kinds.some((kind) => kind.status === "unknown")) return undefined;
  return { inspection, kinds, login, ...(definition === undefined ? {} : { connector: { prior: definition, kinds } }) };
}

// Added after the digest, so keeping the prior definition never by itself forces a restart.
function withConnectorSnapshot<Planned extends Readonly<{ spec: ServiceSpec }>>(planned: Planned, snapshot: ConnectorReading | undefined): Planned {
  return snapshot?.connector === undefined ? planned : { ...planned, spec: { ...planned.spec, connectorSnapshot: snapshot.connector } };
}

/** The connector spec with what its present definition runs, so a restart keeps the same claude and codex. */
export async function keepingConnectorAgents<Planned extends Readonly<{ spec: ServiceSpec }>>(context: AgentReadContext, manager: ServiceManager,
  planned: Planned, problems: string[]): Promise<Planned> {
  if (context.platform !== "darwin") return planned;
  return withConnectorSnapshot(planned, await readConnector(context, manager, planned.spec.target, problems));
}

// Pane PATHs are CAI-5407's; herdr keeps requiring only what the login shell finds.
function herdrAgentKinds(discovered: readonly SetupAgent[], record: MemberInstallRecord): Pick<MemberInstallRecord, "agentKinds"> {
  return discovered.some((kind) => kind !== "gemini") ? { agentKinds: [...discovered] } : record;
}

export async function externalMemberHerdrRunning(config: CairnConfig, manager: ServiceManager, external: ExternalMemberHerdr, tools?: DarwinHerdrVerificationTools): Promise<boolean> {
  const urls = new Set([config.daemon.stateFeedUrl, config.connector?.daemon.clientSocketUrl]);
  const sockets = [];
  for (const saved of external.sockets) {
    const path = socketPath(saved.url);
    if (path === undefined || !urls.delete(saved.url)) return false;
    sockets.push({ path, device: saved.device, inode: saved.inode });
  }
  // Herdr recreates its sockets when it restarts, so verify the live peers at the recorded paths.
  return urls.size === 0 && await verifyDarwinHerdrOwner(manager, external, sockets, tools, "requalify");
}

async function inspectMemberSocket(config: CairnConfig, manager: ServiceManager, plan: ServicePlan, record: MemberInstallRecord, problems: string[]): Promise<void> {
  const state = await manager.inspect(plan.spec.target);
  const saved = record.services[serviceName(plan.spec.target)];
  const owned = state.status === "present" && upgradeOwnsDefinitions(serviceName(plan.spec.target), saved, state.definitions, state.loadedProgram);
  if (owned && state.status === "present" && state.running) return;
  const socket = await readHerdrSocket(decodeURIComponent(new URL(config.daemon.stateFeedUrl).pathname));
  if (socket === "live" || socket === "other") problems.push("member-herdr-socket-owned-by-another-server: --overwrite never adopts a socket owner");
  if (socket === "unreadable") problems.push("member-herdr-socket-unreadable");
}

export function definitionsMatch(left: readonly Readonly<{ path: string; text: string }>[], right: readonly Readonly<{ path: string; text: string }>[]): boolean {
  return left.length === right.length && left.every((definition) => right.some((candidate) => candidate.path === definition.path && candidate.text === definition.text));
}

/** Scans nothing once planning has a problem, so a refused plan never reads the old jobs. Each name keeps the presence read here. */
export async function checkPreviousMemberServices(manager: ServiceManager, record: MemberInstallRecord, plans: readonly ServicePlan[], overwrite: boolean, problems: string[], retained: readonly string[]): Promise<readonly LegacyService[]> {
  if (problems.length > 0) return [];
  const required = new Set([...plans.map((plan) => serviceName(plan.spec.target)), ...retained]);
  const previous: LegacyService[] = [];
  for (const name of Object.keys(record.services).filter((recorded) => !required.has(recorded))) {
    const saved = record.services[name]!;
    if (!overwrite && !record.memberApplication?.pendingCleanup.includes(name)) problems.push("member-service-label-change requires --overwrite");
    const inspection = await manager.inspect(saved.target);
    previous.push({ name, present: inspection.status !== "absent" });
    if (inspection.status === "absent") continue;
    if (inspection.status !== "present" || saved.recorded === null || !definitionsMatch(saved.recorded, inspection.definitions)) problems.push("member-prior-service-modified: old job removal needs its recorded full definition");
  }
  return previous;
}

/**
 * Removes each pending old service and returns the names it kept: an old Herdr service found present without consent stays
 * in the record and in pending cleanup. A service already gone is pruned without a removal.
 */
export async function removePreviousMemberServices(manager: ServiceManager, record: MemberInstallRecord, restartHerdr = false): Promise<readonly string[]> {
  const kept: string[] = [];
  for (const name of record.memberApplication?.pendingCleanup ?? []) {
    const saved = record.services[name];
    if (saved === undefined) throw new Error("member cleanup record missing");
    const inspection = await manager.inspect(saved.target);
    if (inspection.status !== "absent") {
      if (isHerdrService(name) && !restartHerdr) { kept.push(name); continue; }
      if (inspection.status !== "present" || saved.recorded === null || !definitionsMatch(saved.recorded, inspection.definitions)) throw new Error("member old job ownership changed");
      const result = await manager.remove(saved.target);
      if (result.outcome !== "removed" || (await manager.inspect(saved.target)).status !== "absent") throw new Error("member old job removal unconfirmed");
    }
    delete record.services[name];
    record.pendingRestarts = record.pendingRestarts.filter((pending) => pending !== name);
  }
  return kept;
}

export async function checkMemberReadiness(config: CairnConfig, manager: ServiceManager, clock: AdmissionClock, specs: readonly ServiceSpec[],
  relay: Readonly<{ print?: (line: string) => void; relayLookup?: RelayLookup }> = {}): Promise<boolean> {
  const abort = new AbortController();
  const deadline = clock.now() + MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS;
  const cancel = clock.schedule(() => abort.abort(), MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS);
  try {
    while (!abort.signal.aborted && clock.now() < deadline) {
      let ready = true;
      for (const spec of specs) {
        const inspection = await manager.inspect(spec.target);
        if (inspection.status !== "present" || !inspection.loaded || !inspection.running || !windowsTaskAssetHealthy(inspection.definitions, inspection.assetHealth)) ready = false;
      }
      if (ready) {
        const unresolved = await unresolvedRelayHostname(config, relay.relayLookup);
        if (unresolved !== undefined) relay.print?.(`readiness: ${unresolved}`);
        return true;
      }
      await clock.wait(Math.min(100, deadline - clock.now()), abort.signal);
    }
    return false;
  } finally { abort.abort(); cancel(); }
}

export function captureMemberServiceTimeouts(manager: ServiceManager, record: (error: DOMException) => void): ServiceManager {
  // Service application redacts errors; retain tool deadlines for the install refusal.
  const observe = async <Answer>(operation: () => Promise<Answer>): Promise<Answer> => {
    try { return await operation(); }
    catch (error) { if (error instanceof DOMException && error.name === "TimeoutError") record(error); throw error; }
  };
  return {
    render: (spec) => observe(() => manager.render(spec)),
    inspect: (target, detail) => observe(() => manager.inspect(target, detail)),
    register: (spec, apply) => observe(() => manager.register(spec, apply)),
    replace: (spec, beforeStop, apply, beforeRestore) => observe(() => manager.replace(spec, beforeStop, apply, beforeRestore)),
    remove: (target) => observe(() => manager.remove(target)),
    start: (target, expected) => observe(() => manager.start(target, expected)),
  };
}
