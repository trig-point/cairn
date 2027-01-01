import { resolveConfigFilePath, ConfigResolutionError, configSchema, withSystemHome, type CairnConfig, type CairnConfigInput } from "@cairn/contract/config";
import type { ConfigWriteOperations } from "@cairn/contract/config-writer";
import { resolveHostInstallPaths, HOST_INSTALL_SERVICE_PREFIX } from "@cairn/contract/install-config";
import { createWindowsAgentCliResolver, resolveAgentCliInLoginShell, serviceName, type ServiceManager, type ServiceSpec } from "@cairn/host-service";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { requiredHostServices } from "./host-install-services.ts";
import { applyServicePlan, planService, readInstallRecord } from "./host-install-record.ts";
import type { HostPaths } from "./host-install-config.ts";
import { installWait } from "./install-progress.ts";
import { confirmSidecarRestart, hostServiceManager, hostWriteOperations, installAdmissionOptions, waitForHostServices } from "./install-host.ts";
import { resolveMemberContext } from "./install-member.ts";
import type { HostInstallContext, InstallContext } from "./install-types.ts";
import type { InstallRecord } from "./install-shared-types.ts";
import { parseEffectiveMemberConfigText } from "./member-config-render.ts";
import { memberConnectorService } from "./member-connector-service.ts";
import { checkMemberReadiness, keepingConnectorAgents } from "./member-install-services.ts";
import { readOptionalText } from "./optional-text.ts";

/** The services that read the gateway role. */
const ROLE_SERVICES = ["sidecar", "relay", "connector"];

type Services = Readonly<{
  manager: ServiceManager; record: InstallRecord; recordPath: string; configPath: string; config: CairnConfig; paths: HostPaths;
  writes: ConfigWriteOperations | undefined; clock: AdmissionClock; specs: readonly Readonly<{ spec: ServiceSpec; digest: string | null }>[];
}> & (Readonly<{ role: "host"; host: HostInstallContext }> | Readonly<{ role: "member"; context: InstallContext; member: ReturnType<typeof resolveMemberContext> }>);

export type GatewayRoleRestart = Readonly<{ status: "running"; services: readonly string[] }> | Readonly<{ status: "refused"; reason: string }>;

/**
 * Restarts this machine's sidecar, relay and connector from the files now on disk, through the install's own service
 * plan and readiness checks. It serves after writing the new files and after putting the old back.
 */
export async function restartGatewayRoleServices(supplied: InstallContext): Promise<GatewayRoleRestart> {
  try { return await restartServices({ ...supplied, environment: withSystemHome(supplied.environment) }); }
  catch (error) { return { status: "refused", reason: error instanceof Error ? error.message : String(error) }; }
}

async function restartServices(context: InstallContext): Promise<GatewayRoleRestart> {
  const problems: string[] = [];
  const services = await roleServices(context, problems);
  const { manager, record, recordPath, specs } = services;
  const restarted: ServiceSpec[] = [];
  for (const { spec, digest } of specs) {
    const name = serviceName(spec.target);
    if (record.services[name] === undefined) continue;
    // Its definition can be unchanged while the files it read are not.
    if (!record.pendingRestarts.includes(name)) record.pendingRestarts.push(name);
    const plan = await planService(manager, spec, digest!, record, false, problems);
    if (plan === undefined || problems.length > 0) return { status: "refused", reason: problems.join("; ") };
    const confirm = services.role === "host" ? await confirmSidecarRestart(manager, plan, record, services.configPath, services.host) : undefined;
    await applyServicePlan(manager, plan, record, recordPath, services.writes, confirm, { clock: services.clock, installRole: services.role });
    restarted.push(spec);
  }
  if (problems.length > 0 || restarted.length === 0) return { status: "refused", reason: problems.join("; ") || "No service to restart is installed." };
  const unready = await unreadyReason(services, restarted);
  return unready === undefined ? { status: "running", services: restarted.map((spec) => serviceName(spec.target)) } : { status: "refused", reason: unready };
}

async function unreadyReason(services: Services, specs: readonly ServiceSpec[]): Promise<string | undefined> {
  if (services.role === "host") {
    const ready = await waitForHostServices(services.host, services.config, services.manager, services.record.agentKinds ?? [], specs, services.paths);
    return ready.ready ? undefined : ready.reason;
  }
  const { member, config, manager, clock } = services;
  const ready = await installWait(services.context, "waiting for services to start", clock,
    () => (member.readiness ?? checkMemberReadiness)(config, manager, clock, specs), (result) => result);
  return ready ? undefined : "The connector did not start.";
}

async function roleServices(context: InstallContext, problems: string[]): Promise<Services> {
  const configPath = resolveConfigFilePath(context.environment);
  const text = await readOptionalText(configPath);
  if (text === undefined) throw new Error("Cairn is not installed here.");
  const input = restartConfig(text, configPath);
  const parsed = configSchema.safeParse(structuredClone(input));
  if (!parsed.success) throw new Error(`The config at ${configPath} is invalid.`, { cause: parsed.error });
  const config = parsed.data;
  const paths = resolveHostInstallPaths(context.environment, config.daemon.nodeId);
  const record = await readInstallRecord(paths.recordPath, problems);
  const shared = { config, configPath, paths, record, recordPath: paths.recordPath };
  if (config.sidecar.fleet === undefined) {
    const member = resolveMemberContext(context);
    const planned = memberConnectorService(input, paths, member, record.agentKinds ?? [], problems, record.antigravityPaths);
    const connector = await keepingConnectorAgents(member, member.manager, planned, problems);
    return { ...shared, role: "member", context, member, manager: member.manager, writes: member.writeOperations, clock: member.clock ?? admissionClock, specs: [connector] };
  }
  const servicePrefix = context.host?.servicePrefix ?? HOST_INSTALL_SERVICE_PREFIX;
  const supplied: HostInstallContext = { ...context, ...context.host, servicePrefix };
  const resolveCli = supplied.resolveCli ?? (context.platform === "win32" ? createWindowsAgentCliResolver() : resolveAgentCliInLoginShell);
  const manager = hostServiceManager(supplied, paths, resolveCli);
  const writes = hostWriteOperations(supplied);
  const host: HostInstallContext = { ...supplied, resolveCli, manager, ...installAdmissionOptions(supplied, paths, manager),
    ...(writes === undefined ? {} : { writeOperations: writes }) };
  const required = await requiredHostServices(config, text, undefined, paths, host, "herdr", problems, record);
  const specs = await Promise.all(required.filter(({ spec }) => ROLE_SERVICES.includes(serviceName(spec.target).split(".").at(-1)!))
    .map(async (entry) => serviceName(entry.spec.target).endsWith(".connector") ? keepingConnectorAgents({ platform: host.platform, resolveCli }, manager, entry, problems) : entry));
  return { ...shared, role: "host", host, manager, writes, clock: host.clock ?? admissionClock, specs };
}

function restartConfig(text: string, path: string): CairnConfigInput {
  try { return JSON.parse(parseEffectiveMemberConfigText(text, path)) as CairnConfigInput; }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error(`The config at ${path} is not valid JSON.`, { cause: error });
    if (error instanceof ConfigResolutionError) throw new Error(`The config at ${path} is invalid.`, { cause: error });
    throw error;
  }
}
