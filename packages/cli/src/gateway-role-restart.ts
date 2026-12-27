import { resolveConfigFilePath, configSchema, type CairnConfigInput } from "@cairn/contract/config";
import { resolveHostInstallPaths, HOST_INSTALL_SERVICE_PREFIX } from "@cairn/contract/install-config";
import { createWindowsAgentCliResolver, resolveAgentCliInLoginShell, serviceName, type ServiceManager, type ServiceSpec } from "@cairn/host-service";
import { admissionClock } from "./admission-probe.ts";
import { requiredHostServices } from "./host-install-services.ts";
import { applyServicePlan, planService, readInstallRecord } from "./host-install-record.ts";
import { hostServiceManager } from "./install-host.ts";
import { resolveMemberContext } from "./install-member.ts";
import type { HostInstallContext, InstallContext } from "./install-types.ts";
import type { InstallRecord } from "./install-shared-types.ts";
import { parseEffectiveMemberConfigText } from "./member-config-render.ts";
import { memberConnectorService } from "./member-connector-service.ts";
import { readOptionalText } from "./optional-text.ts";

/** The services that read the gateway role. */
const ROLE_SERVICES = ["sidecar", "relay", "connector"];

type Services = Readonly<{ manager: ServiceManager; record: InstallRecord; recordPath: string; role: "host" | "member";
  specs: readonly Readonly<{ spec: ServiceSpec; digest: string | null }>[] }>;

export type GatewayRoleRestart = Readonly<{ status: "running"; services: readonly string[] }> | Readonly<{ status: "refused"; reason: string }>;

/**
 * Restarts this machine's sidecar, relay and connector from the files now on disk, through the install's own service
 * plan, and asks each supervisor whether it runs. It serves after writing the new files and after putting the old back.
 */
export async function restartGatewayRoleServices(context: InstallContext): Promise<GatewayRoleRestart> {
  const problems: string[] = [];
  const { manager, record, recordPath, role, specs } = await roleServices(context, problems);
  const clock = context.host?.clock ?? context.member?.clock ?? admissionClock;
  const restarted: string[] = [];
  for (const { spec, digest } of specs) {
    const name = serviceName(spec.target);
    if (record.services[name] === undefined) continue;
    // Its definition can be unchanged while the files it read are not.
    if (!record.pendingRestarts.includes(name)) record.pendingRestarts.push(name);
    const plan = await planService(manager, spec, digest!, record, false, problems);
    if (plan === undefined || problems.length > 0) return { status: "refused", reason: problems.join("; ") };
    await applyServicePlan(manager, plan, record, recordPath, context.writeOperations, undefined, { clock, installRole: role });
    const state = await manager.inspect(spec.target);
    if (state.status !== "present" || !state.loaded || !state.running) return { status: "refused", reason: `${name} is not running.` };
    restarted.push(name);
  }
  if (problems.length > 0 || restarted.length === 0) return { status: "refused", reason: problems.join("; ") || "No service to restart is installed." };
  return { status: "running", services: restarted };
}

async function roleServices(context: InstallContext, problems: string[]): Promise<Services> {
  const configPath = resolveConfigFilePath(context.environment);
  const text = await readOptionalText(configPath);
  if (text === undefined) throw new Error("Cairn is not installed here.");
  const input = JSON.parse(parseEffectiveMemberConfigText(text, configPath)) as CairnConfigInput;
  const config = configSchema.parse(structuredClone(input));
  const paths = resolveHostInstallPaths(context.environment, config.daemon.nodeId);
  const record = await readInstallRecord(paths.recordPath, problems);
  if (config.sidecar.fleet === undefined) {
    const member = resolveMemberContext(context);
    const connector = memberConnectorService(input, paths, member, record.agentKinds ?? [], problems, record.antigravityPaths);
    return { manager: member.manager, record, recordPath: paths.recordPath, role: "member", specs: [connector] };
  }
  const servicePrefix = context.host?.servicePrefix ?? HOST_INSTALL_SERVICE_PREFIX;
  const supplied: HostInstallContext = { ...context, ...context.host, servicePrefix };
  const resolveCli = supplied.resolveCli ?? (context.platform === "win32" ? createWindowsAgentCliResolver() : resolveAgentCliInLoginShell);
  const manager = hostServiceManager(supplied, paths, resolveCli);
  const required = await requiredHostServices(config, text, undefined, paths, { ...supplied, resolveCli, manager }, "cloudflared", "herdr", problems, record);
  const specs = required.filter(({ spec }) => ROLE_SERVICES.includes(serviceName(spec.target).split(".").at(-1)!));
  return { manager, record, recordPath: paths.recordPath, role: "host", specs };
}
