import { isDeepStrictEqual } from "node:util";
import { configSchema } from "@cairn/contract/config";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { buildMemberInstallConfig } from "@cairn/contract/install-config";
import { serviceName, type createLaunchdServiceManager } from "@cairn/host-service";
import { admissionClock } from "./admission-probe.ts";
import { isHerdrService, writeInstallRecord } from "./host-install-record.ts";
import { installPhase } from "./install-progress.ts";
import { markInstallReceipt, openInstallReceipt, receiptSite, recordServicePlan } from "./install-receipt-writes.ts";
import { decodeConfigBytes, readOptionalBytes } from "./member-config-copy.ts";
import { launchdJobRetirement } from "./member-handoff-launchd.ts";
import { memberHerdrRestore, recoverMemberHerdrConfig } from "./member-herdr-restore.ts";
import { planMemberConfig, preflightMemberPrograms } from "./member-install-config.ts";
import { checkMemberReadiness, externalMemberHerdrRunning, memberServiceTarget, planMemberServices } from "./member-install-services.ts";
import { socketPath } from "./member-install-record.ts";
import type { ExternalMemberHerdr, MemberInstallRequest, ResolvedMemberContext } from "./member-install-types.ts";
import type { HerdrResumeIssue, InstallOutcome } from "./install-shared-types.ts";

type Refusal = Extract<InstallOutcome, { status: "refused" }>;
const ALREADY_MANAGED = "Herdr is already managed by Cairn.";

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
    print(agents.length === 0 ? "No agents to resume." : `Agents to resume: ${agents.join(", ")}.`);
  }
  return { status: "checked", member: true };
}

/** A take-over that was killed leaves the old job disabled with the record unchanged, so the next one puts it back first. */
export async function recoverInterruptedTakeOver(request: MemberInstallRequest, context: ResolvedMemberContext): Promise<void> {
  if (context.platform !== "darwin") return;
  const problems: string[] = [];
  const external = (await planMemberConfig(request, context, problems))?.record.member?.externalHerdr;
  if (external === undefined || problems.length > 0) return;
  const old = retirement(context, external, undefined);
  if (!await old.disabled()) return;
  const managed = memberServiceTarget(context, "herdr");
  if ((await context.manager.inspect(managed)).status !== "absent") await removeManaged(context, managed);
  await old.restore(() => Promise.resolve());
  context.print?.("Restarted the old Herdr that an interrupted take-over had stopped.");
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
  // Stopping the old Herdr would end this process too, leaving neither Herdr running.
  const { HERDR_PANE_ID: pane, HERDR_SOCKET_PATH: socket } = context.environment;
  if (pane !== undefined && (socket === undefined || ready.external.sockets.some(saved => socketPath(saved.url) === socket))) {
    return refused("Run the take-over from a terminal outside this Herdr session.");
  }
  try { return await replaceHerdr(ready, context, resumeIssues); }
  finally { await recoverMemberHerdrConfig(ready.plan.paths, context.platform, context.writeOperations); }
}

type Undo = Readonly<{
  context: ResolvedMemberContext; service: Ready["service"]; restore: Ready["restore"]; old: ReturnType<typeof retirement>;
  recordPath: string; before: Buffer | undefined; original: string; resumeIssues: HerdrResumeIssue[];
}>;

/** Removes the new job, restarts the old one and puts the record's bytes back. */
async function putBack(reason: string, registering: boolean, { context, service, old, restore, recordPath, before, original, resumeIssues }: Undo): Promise<Refusal> {
  try {
    if (registering && (await context.manager.inspect(service.spec.target)).status !== "absent") await removeManaged(context, service.spec.target);
    const stopped = await old.processGone();
    await old.restore(() => Promise.resolve());
    const now = await readOptionalBytes(recordPath);
    if (!isDeepStrictEqual(now, before)) await writeConfigFileAtomically(recordPath, original, { replaceExisting: now !== undefined }, context.writeOperations);
    // An old Herdr that never exited still holds its agents, so there is nothing to resume.
    if (stopped) resumeIssues.push(...await restore.finish());
  } catch (rollback) {
    resumeIssues.push(...await restore.interrupted("Take-over failed"));
    return refused(`Take-over failed: ${reason}. The old Herdr could not be restarted: ${rollback instanceof Error ? rollback.message : String(rollback)} Rerun with --take-over-herdr.`);
  }
  return refused(`Take-over failed: ${reason.replace(/\.$/u, "")}. The old Herdr is running again and the install record is unchanged.`);
}

async function replaceHerdr({ plan, config, external, service, restore }: Ready, context: ResolvedMemberContext,
  resumeIssues: HerdrResumeIssue[]): Promise<Refusal | undefined> {
  const { recordPath } = plan.paths;
  const before = await readOptionalBytes(recordPath);
  const original = before === undefined ? undefined : decodeConfigBytes(before);
  const running = await context.manager.inspect({ kind: "launchd", label: external.label });
  if (original === undefined || running.status !== "present" || running.pid === undefined) return refused("External Herdr ownership changed.");
  const old = retirement(context, external, running.pid);
  const problem = await restore.prepare(true, true);
  if (problem !== undefined) return refused(problem);
  const name = serviceName(service.spec.target);
  let registering = false;
  try {
    installPhase(context, `stopping ${external.label}`);
    await old.stop();
    installPhase(context, `starting ${name}`);
    registering = true;
    const applied = await context.manager.register(service.spec, service.apply);
    if (applied.outcome !== "registered") throw new Error("message" in applied ? applied.message : `${name} was not registered.`);
    const ready = await (context.readiness ?? ((checked, manager, clock) => checkMemberReadiness(checked, manager, clock, [service.spec])))(
      config, context.manager, context.clock ?? admissionClock);
    if (!ready) throw new Error(`${name} did not start.`);
    const unanswered = await restore.answering();
    if (unanswered !== undefined) throw new Error(unanswered);
    const record = structuredClone(plan.record);
    delete record.member!.externalHerdr;
    record.services[name] = { target: service.spec.target, recorded: service.definitions, pending: null, adopted: false, appliedDigest: service.digest };
    await writeInstallRecord(recordPath, record, context.writeOperations);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return putBack(reason, registering, { context, service, old, restore, recordPath, before, original, resumeIssues });
  }
  context.print?.("Herdr is now managed by Cairn.");
  resumeIssues.push(...await restore.finish());
  const site = receiptSite(context.environment, context.platform, "install-member");
  await openInstallReceipt(site, []);
  await recordServicePlan(site, service);
  await markInstallReceipt(site, "end");
  return undefined;
}
