import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { AdapterConfigError, adapterConfigPath, readAdapterConfig, yoProgramPath } from "@cairn/connector/yo-adapter";
import { configSchema } from "@cairn/contract/config";
import { LOOPBACK_BIND_HOST } from "@cairn/contract/install-config";
import { serviceName, type ServiceManager, type ServiceSpec } from "@cairn/host-service";
import { admissionClock } from "./admission-probe.ts";
import { applyServicePlan, digest, HostServiceFailure, planService, ServiceReplacementBlocked, serviceOperationLabel, unreadableServiceProblem, upgradeOwnsDefinitions, writeInstallRecord, type ServicePlan } from "./host-install-record.ts";
import { connectorReleaseDigest } from "./host-install-services.ts";
import { installWait } from "./install-progress.ts";
import { markInstallReceipt, receiptSite, recordServicePlan } from "./install-receipt-writes.ts";
import { memberServiceTarget } from "./member-connector-service.ts";
import type { MemberConfigPlan } from "./member-install-config.ts";
import type { ResolvedMemberContext } from "./member-install-types.ts";

export function yoAdapterServiceName(context: Pick<ResolvedMemberContext, "platform" | "servicePrefix">): string {
  return serviceName(memberServiceTarget(context, "yo-adapter"));
}

/**
 * The optional yo adapter job, outside the required member services: it never fails an install for its
 * own service. A record that cannot be written and a cancelled run still throw.
 */
export async function reconcileYoAdapter(plan: MemberConfigPlan, context: ResolvedMemberContext, overwrite: boolean): Promise<void> {
  if (context.platform !== "darwin") return;
  context.signal?.throwIfAborted();
  const adapter = configSchema.parse(plan.config).connector?.yoAdapter;
  try {
    if (adapter?.role === "provider") await applyYoAdapter(plan, context, adapter.adapterPort, overwrite);
    else await retireYoAdapter(plan, context);
  } catch (error) {
    context.signal?.throwIfAborted();
    if (!(error instanceof HostServiceFailure || error instanceof ServiceReplacementBlocked)) throw error;
    context.print?.(`yo adapter: ${error.message}; rerun cairn install member to retry`);
  }
}

async function applyYoAdapter(plan: MemberConfigPlan, context: ResolvedMemberContext, port: number, overwrite: boolean): Promise<void> {
  const settings = await adapterSettings(plan.paths.home, port);
  if (typeof settings !== "string") return context.print?.(`yo adapter: not changed: ${settings.problem}`);
  const problems: string[] = [];
  const release = connectorReleaseDigest(context, problems);
  const planned = problems.length > 0 ? undefined : await planService(context.manager, yoAdapterSpec(plan, context, port),
    digest(JSON.stringify({ release, settings })), plan.record, overwrite, problems);
  if (planned === undefined) return context.print?.(`yo adapter: not changed: ${problems.join("; ")}`);
  if (planned.operation === "skip") return;
  // A job already on this port is its listener; any other port must be free before a job is stopped for it.
  const registers = planned.operation === "register";
  const taken = registers || !await jobListensOn(context, planned.spec.target, port) ? await listenRefusal(port) : undefined;
  if (taken !== undefined) return context.print?.(`yo adapter: port ${port} ${taken}; ${registers ? "not installed" : "not changed"}`);
  await applyPlanned(plan, context, planned);
  context.print?.("yo adapter: registered; it needs a login session");
}

async function applyPlanned(plan: MemberConfigPlan, context: ResolvedMemberContext, planned: ServicePlan): Promise<void> {
  const name = serviceName(planned.spec.target);
  // No pending restart is marked: a stopped adapter must not make the next member install unsteady.
  plan.record.services[name] ??= { target: planned.spec.target, recorded: null, pending: null, adopted: planned.adopted, appliedDigest: null };
  const site = receiptSite(context.environment, context.platform, "install-member");
  const clock = context.clock ?? admissionClock;
  await markInstallReceipt(site, "begin");
  try {
    await installWait(context, `${serviceOperationLabel(planned.operation === "replace" ? "replace" : "register")} yo-adapter`, clock,
      () => applyServicePlan(context.manager, planned, plan.record, plan.paths.recordPath, context.writeOperations, undefined, { clock, installRole: "member" },
        (applied) => recordServicePlan(site, applied)));
  } finally { await markInstallReceipt(site, "end"); }
}

/** The settings file's text, for the digest, or the check it failed. A value from the file is never named. */
async function adapterSettings(home: string, port: number): Promise<string | Readonly<{ problem: string }>> {
  const path = adapterConfigPath(home);
  try {
    if (readAdapterConfig(path, process.getuid!()).listenPort !== port) return { problem: "adapter.json listenPort differs from connector.yoAdapter.adapterPort" };
    await access(yoProgramPath(home), constants.X_OK);
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof AdapterConfigError) return { problem: error.message };
    const { code } = error as NodeJS.ErrnoException;
    if (code === undefined) throw error;
    return { problem: `yo is missing or not runnable at ${yoProgramPath(home)} (${code})` };
  }
}

/** The job reads its port from adapter.json; the argument is how a later run knows which port it was given. */
const portArgument = (port: number) => `--port=${port}`;

async function jobListensOn(context: ResolvedMemberContext, target: ServiceSpec["target"], port: number): Promise<boolean> {
  const inspection = await context.manager.inspect(target);
  return inspection.status === "present" && inspection.definitions.some(({ text }) => text.includes(`<string>${portArgument(port)}</string>`));
}

function yoAdapterSpec(plan: MemberConfigPlan, context: ResolvedMemberContext, port: number): ServiceSpec {
  const { home, configHome, stateHome, logDirectory } = plan.paths;
  const nodeProgram = context.nodeProgram ?? process.execPath;
  return {
    target: memberServiceTarget(context, "yo-adapter"),
    program: nodeProgram,
    arguments: [join(context.repositoryRoot, "packages", "connector", "dist", "yo-adapter", "bin.js"), portArgument(port)],
    workingDirectory: home,
    environment: { HOME: home, XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: stateHome },
    agentCommands: [],
    run: { kind: "always", restartThrottleSeconds: 3 },
    logPath: join(logDirectory, "yo-adapter.log"),
    logNode: nodeProgram,
  };
}

/** Why the port cannot be taken: the program that ran before may still be serving it. */
function listenRefusal(port: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EADDRINUSE" ? "is in use" : `cannot be opened (${error.code})`));
    probe.listen(port, LOOPBACK_BIND_HOST, () => probe.close(() => resolve(undefined)));
  });
}

async function retireYoAdapter(plan: MemberConfigPlan, context: ResolvedMemberContext): Promise<void> {
  const name = yoAdapterServiceName(context);
  const saved = plan.record.services[name];
  if (saved === undefined) return;
  const inspection = await context.manager.inspect(saved.target);
  if (inspection.status === "unreadable") {
    return context.print?.(`yo adapter: ${unreadableServiceProblem(name, inspection)}; rerun cairn install member to retry`);
  }
  if (inspection.status !== "absent") {
    if (!upgradeOwnsDefinitions(name, saved, inspection.definitions, inspection.loadedProgram)) {
      return context.print?.(`yo adapter: kept ${name}; it differs from its record`);
    }
    const failure = await installWait(context, "removing yo-adapter", context.clock ?? admissionClock,
      () => removalFailure(context.manager, saved.target), (result) => result === undefined);
    context.signal?.throwIfAborted();
    if (failure !== undefined) return context.print?.(`yo adapter: could not remove ${name} (${failure}); rerun cairn install member to retry`);
  }
  delete plan.record.services[name];
  plan.record.pendingRestarts = plan.record.pendingRestarts.filter((pending) => pending !== name);
  await writeInstallRecord(plan.paths.recordPath, plan.record, context.writeOperations);
}

async function removalFailure(manager: ServiceManager, target: ServiceSpec["target"]): Promise<string | undefined> {
  try {
    const { outcome } = await manager.remove(target);
    const after = await manager.inspect(target);
    return outcome === "removed" && after.status === "absent" ? undefined : `outcome ${outcome}, job ${after.status}`;
  } catch (error) { return error instanceof Error ? error.message : String(error); }
}
