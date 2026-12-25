import { isDeepStrictEqual } from "node:util";
import { configSchema } from "@cairn/contract/config";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { buildMemberInstallConfig } from "@cairn/contract/install-config";
import { serviceName, type createLaunchdServiceManager } from "@cairn/host-service";
import { admissionClock } from "./admission-probe.ts";
import { isHerdrService, writeInstallRecord } from "./host-install-record.ts";
import { installPhase, installWait } from "./install-progress.ts";
import { markInstallReceipt, openInstallReceipt, receiptSite, recordServicePlan } from "./install-receipt-writes.ts";
import { decodeConfigBytes, readOptionalBytes } from "./member-config-copy.ts";
import { launchdJobRetirement } from "./member-handoff-launchd.ts";
import { memberHerdrRestore, recoverMemberHerdrConfig } from "./member-herdr-restore.ts";
import { putRestartPairBack } from "./herdr-restart-switch.ts";
import { planMemberConfig, preflightMemberPrograms } from "./member-install-config.ts";
import { checkMemberReadiness, externalHerdrStopped, externalMemberHerdrRunning, OLD_HERDR_NOT_RESTARTED, memberServiceTarget, planMemberServices } from "./member-install-services.ts";
import { socketPath } from "./member-install-record.ts";
import { uncancelledRunner } from "./setup-command-runner.ts";
import type { ExternalMemberHerdr, MemberInstallContext, MemberInstallRequest, ResolvedMemberContext } from "./member-install-types.ts";
import type { HerdrResumeIssue, InstallOutcome } from "./install-shared-types.ts";

type Refusal = Extract<InstallOutcome, { status: "refused" }>;
const ALREADY_MANAGED = "Herdr is already managed by Cairn.";

function agentLine(agents: readonly string[]): string {
  return agents.length === 0 ? "No agents to resume." : `Agents to resume: ${agents.join(", ")}.`;
}

function refused(reason: string): Refusal { return { status: "refused", reason }; }

function launchdManager(context: ResolvedMemberContext) {
  if (!("unload" in context.manager)) throw new Error("This service manager cannot unload a launch job.");
  return context.manager as ReturnType<typeof createLaunchdServiceManager>;
}

function retirement(context: ResolvedMemberContext, external: ExternalMemberHerdr, pid: number | undefined) {
  const invoke = context.runTool;
  return launchdJobRetirement({ label: external.label, plistPath: external.plistPath, plistDigest: external.definitionDigest, pid },
    `gui/${String(process.getuid!())}`, launchdManager(context), { title: "Old", noun: "Herdr" },
    { progress: context.progress, phases: context.phases, signal: context.signal, ...(context.print === undefined ? {} : { print: context.print }) },
    invoke, invoke, context.clock ?? admissionClock);
}

async function unfitExternalHerdr(plan: Ready["plan"], config: Ready["config"], external: ExternalMemberHerdr,
  context: ResolvedMemberContext): Promise<string | undefined> {
  if (!await externalMemberHerdrRunning(config, context.manager, external, { runTool: context.runTool, runPlist: context.runHerdrPlist })
    || (await context.manager.inspect(memberServiceTarget(context, "herdr"))).status !== "absent") return "External Herdr ownership changed.";
  const session = plan.config.daemon?.session;
  const canonical = buildMemberInstallConfig({ nodeId: plan.nodeId, uplinkUrl: plan.uplinkUrl,
    environment: context.environment, repositoryRoot: context.repositoryRoot, nodeProgram: context.nodeProgram ?? process.execPath,
    connectorLabel: `${context.servicePrefix}connector`, ...(session === undefined ? {} : { session }) });
  if (canonical.daemon?.stateFeedUrl !== config.daemon.stateFeedUrl
    || canonical.connector?.daemon.clientSocketUrl !== config.connector?.daemon.clientSocketUrl) {
    return "The old Herdr uses sockets that Cairn's Herdr would not serve. Take-over refused.";
  }
  return undefined;
}

/** Every check and the planned managed job, read without writing; "managed" when there is nothing to take over. */
async function readTakeOver(request: MemberInstallRequest, context: ResolvedMemberContext): Promise<Refusal | "managed" | Ready> {
  if (context.platform !== "darwin") return refused("--take-over-herdr requires macOS.");
  const problems: string[] = [];
  const plan = await planMemberConfig(request, context, problems);
  if (plan === undefined || problems.length > 0) return refused(problems.join("; "));
  const external = plan.record.member?.externalHerdr;
  if (external === undefined) return "managed";
  const config = configSchema.parse(plan.config);
  const unfit = await unfitExternalHerdr(plan, config, external, context);
  if (unfit !== undefined) return refused(unfit);
  // The program a later rerun resolves, so that rerun plans no second Herdr restart.
  const herdr = await preflightMemberPrograms(request, context, problems);
  if (herdr === undefined || problems.length > 0) return refused(problems.join("; "));
  const services = await planMemberServices(plan.config, plan.paths, context, context.manager, structuredClone(plan.record), herdr, false, problems, undefined, true);
  const service = services.find(planned => isHerdrService(serviceName(planned.spec.target)));
  if (problems.length > 0 || service === undefined) return refused(problems.join("; ") || "Cannot plan the Herdr service.");
  const restore = memberHerdrRestore(plan, config, context);
  if (restore === undefined) return refused("member connector configuration missing");
  const problem = await restore.prepare(true, false);
  if (problem !== undefined) return refused(problem);
  return { plan, config, external, herdr, service, restore };
}

type Ready = Readonly<{
  plan: NonNullable<Awaited<ReturnType<typeof planMemberConfig>>>;
  config: ReturnType<typeof configSchema.parse>;
  external: ExternalMemberHerdr;
  herdr: string;
  service: Awaited<ReturnType<typeof planMemberServices>>[number];
  restore: NonNullable<ReturnType<typeof memberHerdrRestore>>;
}>;

export async function planMemberHerdrTakeOver(request: MemberInstallRequest, context: ResolvedMemberContext): Promise<Refusal | { status: "checked"; member: true }> {
  const ready = await readTakeOver(request, context);
  const print = (line: string) => context.print?.(line);
  if (ready === "managed") print(ALREADY_MANAGED);
  else if ("status" in ready) return ready;
  else {
    const { external, herdr, service, restore, plan } = ready;
    const agents = await restore.attached();
    print("Take-over plan:");
    print(`Disable and unload launch job ${external.label}. Its file stays at ${external.plistPath}.`);
    print(`Install launch job ${serviceName(service.spec.target)} running ${herdr}.`);
    print(`Record Herdr as managed by Cairn in ${plan.paths.recordPath}.`);
    print("Restart Herdr, which ends its panes.");
    print(agentLine(agents));
  }
  return { status: "checked", member: true };
}

/**
 * A command that brought no cancel signal gets one for this work, so Ctrl-C, a termination or a closed
 * terminal ends in the put-back instead of ending the process. Later signals change nothing.
 */
export async function withTakeOverSignal<Context extends ResolvedMemberContext, Result>(context: Context, work: (context: Context) => Promise<Result>): Promise<Result> {
  if (context.signal !== undefined) return work(context);
  const controller = new AbortController();
  const cancel = (): void => { controller.abort(); };
  // A closed terminal fails every later write, which would end the process during the put-back.
  const lostOutput = (): void => undefined;
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const name of signals) process.on(name, cancel);
  for (const stream of [process.stdout, process.stderr]) stream.on("error", lostOutput);
  try { return await work({ ...context, signal: controller.signal }); }
  finally {
    for (const name of signals) process.off(name, cancel);
    for (const stream of [process.stdout, process.stderr]) stream.off("error", lostOutput);
  }
}

/**
 * A terminal's Ctrl-C reaches its whole process group, so `cairn install` runs a take-over's commands in
 * groups of their own, as setup does. A caller that brought a signal or a runner keeps it.
 */
export function withOwnCommandGroup<Supplied extends MemberInstallContext>(request: MemberInstallRequest, supplied: Supplied): Supplied {
  const { platform, environment, member } = supplied;
  if (request.takeOverHerdr !== true || platform !== "darwin" || member?.signal !== undefined || member?.runTool !== undefined) return supplied;
  // The take-over reads process births from `ps`, whose format follows the locale and time zone.
  const run = uncancelledRunner({ platform, architecture: process.arch, signal: new AbortController().signal,
    environment: { ...environment, LC_ALL: "C", TZ: "UTC" } });
  return { ...supplied, member: { ...supplied.member, runTool: run, recoveryTool: run } };
}

/** Putting the old Herdr back must finish after a cancel, so it runs with neither the signal nor a runner bound to it. */
function uncancelled(context: ResolvedMemberContext): ResolvedMemberContext {
  const rest: Omit<ResolvedMemberContext, "signal"> & { signal?: AbortSignal } = { ...context };
  delete rest.signal;
  return { ...rest, ...(context.recoveryTool === undefined ? {} : { runTool: context.recoveryTool }),
    manager: context.recoveryManager ?? context.manager };
}

// Stopping the old Herdr ends every process in it, and Cairn's Herdr serves the same socket.
export function insideTakeOverHerdr({ environment }: ResolvedMemberContext, external: ExternalMemberHerdr): boolean {
  const { HERDR_PANE_ID: pane, HERDR_SOCKET_PATH: socket } = environment;
  return pane !== undefined && (socket === undefined || external.sockets.some(saved => socketPath(saved.url) === socket));
}

function notRestarted(error: unknown): string {
  return `${OLD_HERDR_NOT_RESTARTED}: ${error instanceof Error ? error.message : String(error)} Rerun with --take-over-herdr.`;
}

/** The one way out of a take-over that did not finish, wherever it stopped: the new job goes and the old one runs. */
async function restartOldHerdr(context: ResolvedMemberContext, external: ExternalMemberHerdr, old: ReturnType<typeof retirement>): Promise<void> {
  const managed = memberServiceTarget(context, "herdr");
  if ((await context.manager.inspect(managed)).status !== "absent") await removeManaged(context, managed);
  await old.restore(() => Promise.resolve());
}
export async function recoverInterruptedTakeOver(request: MemberInstallRequest, context: ResolvedMemberContext): Promise<Refusal | undefined> {
  if (context.platform !== "darwin") return undefined;
  const problems: string[] = [];
  const plan = await planMemberConfig(request, context, problems);
  const external = plan?.record.member?.externalHerdr;
  if (plan === undefined || external === undefined || problems.length > 0) return undefined;
  const calm = uncancelled(context);
  const old = retirement(calm, external, undefined);
  if (!await old.disabled() && !await externalHerdrStopped(calm.manager, external)) return undefined;
  try {
    // Settled before the old Herdr starts: with the switch written its restore stays off, and Cairn restarts agents.
    await recoverMemberHerdrConfig(plan.paths, calm.platform, calm.writeOperations);
    await putRestartPairBack(plan.paths, calm);
    await restartOldHerdr(calm, external, old);
    const unanswered = await memberHerdrRestore(plan, configSchema.parse(plan.config), calm)?.answering();
    if (unanswered !== undefined) throw new Error(unanswered);
  } catch (error) { return refused(notRestarted(error)); }
  context.print?.("Restarted the old Herdr that an interrupted take-over had stopped.");
  return undefined;
}

async function removeManaged(context: ResolvedMemberContext, target: Parameters<ResolvedMemberContext["manager"]["remove"]>[0]): Promise<void> {
  const result = await context.manager.remove(target);
  if (result.outcome !== "removed" || (await context.manager.inspect(target)).status !== "absent") {
    throw new Error(`Could not remove ${serviceName(target)}.`);
  }
}

/**
 * Replaces a recorded external Herdr with Cairn's own job. The record changes last, in one write, so any
 * earlier failure puts the old job back and leaves the record as it was.
 */
export async function takeOverMemberHerdr(request: MemberInstallRequest, context: ResolvedMemberContext,
  resumeIssues: HerdrResumeIssue[]): Promise<Refusal | undefined> {
  const ready = await readTakeOver(request, context);
  if (ready === "managed") { context.print?.(ALREADY_MANAGED); return; }
  if ("status" in ready) return ready;
  try { return await replaceHerdr(ready, context, resumeIssues); }
  finally { await recoverMemberHerdrConfig(ready.plan.paths, context.platform, context.writeOperations); }
}

type Undo = Readonly<{
  context: ResolvedMemberContext; external: ExternalMemberHerdr; restore: Ready["restore"]; pid: number;
  paths: Ready["plan"]["paths"]; recordPath: string; before: Buffer | undefined; original: string; resumeIssues: HerdrResumeIssue[];
}>;

/** Restarts the old Herdr, resumes its agents and puts the record's bytes back. */
async function putBack(reason: string, { context, external, restore, paths, pid, recordPath, before, original, resumeIssues }: Undo): Promise<Refusal> {
  const calm = uncancelled(context);
  const old = retirement(calm, external, pid);
  try {
    await putRestartPairBack(paths, calm);
    await restartOldHerdr(calm, external, old);
    // Read after the restart, which waits for a slow exit.
    const stopped = await old.processGone();
    const now = await readOptionalBytes(recordPath);
    if (!isDeepStrictEqual(now, before)) await writeConfigFileAtomically(recordPath, original, { replaceExisting: now !== undefined }, context.writeOperations);
    // An old Herdr that never exited still holds its agents, so there is nothing to resume.
    if (stopped) resumeIssues.push(...await restore.finish(new AbortController().signal));
    else restore.release();
  } catch (rollback) {
    resumeIssues.push(...await restore.interrupted("Take-over failed"));
    return refused(`Take-over failed: ${reason}. ${notRestarted(rollback)}`);
  }
  return refused(`Take-over failed: ${reason.replace(/\.$/u, "")}. The old Herdr is running again and the install record is unchanged.`);
}

async function startManaged(context: ResolvedMemberContext, config: Ready["config"], service: Ready["service"], name: string): Promise<void> {
  const applied = await context.manager.register(service.spec, service.apply);
  if (applied.outcome !== "registered") throw new Error("message" in applied ? applied.message : `${name} was not registered.`);
  const ready = await (context.readiness ?? ((checked, manager, clock) => checkMemberReadiness(checked, manager, clock, [service.spec])))(
    config, context.manager, context.clock ?? admissionClock);
  if (!ready) throw new Error(`${name} did not start.`);
}

async function replaceHerdr({ plan, config, external, service, restore }: Ready, context: ResolvedMemberContext,
  resumeIssues: HerdrResumeIssue[]): Promise<Refusal | undefined> {
  const { recordPath } = plan.paths;
  const before = await readOptionalBytes(recordPath);
  const original = before === undefined ? undefined : decodeConfigBytes(before);
  const running = await context.manager.inspect({ kind: "launchd", label: external.label });
  if (original === undefined || running.status !== "present" || running.pid === undefined) return refused("External Herdr ownership changed.");
  const old = retirement(context, external, running.pid);
  // A killed run leaves the person this list.
  const agents = await restore.attached();
  context.print?.(agentLine(agents));
  const problem = await restore.prepare(true, true);
  if (problem !== undefined) return refused(problem);
  const name = serviceName(service.spec.target);
  // The receipt names the new job before it exists, so an uninstall removes it wherever this stops.
  const site = receiptSite(context.environment, context.platform, "install-member");
  await openInstallReceipt(site, []);
  await recordServicePlan(site, service);
  try {
    installPhase(context, `stopping ${external.label}`);
    await old.stop();
    await installWait({ ...context, elapsed: true }, `starting ${name}`, context.clock ?? admissionClock,
      () => startManaged(context, config, service, name));
    const unanswered = await restore.answering();
    if (unanswered !== undefined) throw new Error(unanswered);
    const record = structuredClone(plan.record);
    delete record.member!.externalHerdr;
    record.services[name] = { target: service.spec.target, recorded: service.definitions, pending: null, adopted: false, appliedDigest: service.digest };
    context.signal?.throwIfAborted();
    await writeInstallRecord(recordPath, record, context.writeOperations);
  } catch (error) {
    const reason = context.signal?.aborted === true ? "cancelled" : error instanceof Error ? error.message : String(error);
    return await putBack(reason, { context, external, restore, paths: plan.paths, pid: running.pid, recordPath, before, original, resumeIssues });
  } finally { await markInstallReceipt(site, "end"); }
  context.print?.("Herdr is now managed by Cairn.");
  // The record already says managed, so a late cancel must not drop the resumes.
  resumeIssues.push(...await restore.finish(new AbortController().signal));
  return undefined;
}
