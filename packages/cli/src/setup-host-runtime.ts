import type { HerdrResumeIssue } from "./install-shared-types.ts";
import { join, win32 } from "node:path";
import { recordedHerdr } from "./recorded-herdr.ts";
import { isDeepStrictEqual } from "node:util";
import { lookup } from "node:dns/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { configSchema, type CairnConfig } from "@cairn/contract/config";
import { parseCorpusConfig, shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { expectedHostCompletion, HOST_INSTALL_SERVICE_PREFIX, hostInstallMode, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { createWindowsTaskServiceManager, resolveAgentCliInLoginShell, createWindowsAgentCliResolver, measureNativeFileReads, serviceName, type NativeFileMeasurements, type ServiceManager } from "@cairn/host-service";
import { createCairnLaunchdManager } from "./install-launchd.ts";
import { readProtectedText } from "./admission-files.ts";
import { admissionClock, preflightAdmission, type AdmissionClock } from "./admission-probe.ts";
import { readOptionalText, plannedHostMode, planHostConfig, validateHostFlags, verifyCommittedHostConfigs, verifyLegacyHostPlan, type HostPaths } from "./host-install-config.ts";
import { hostCutoverPending, retireLocalHostSignIns } from "./host-install-cutover.ts";
import { hostWriteOperations } from "./install-host.ts";
import { tryTakeRunLock } from "./backup/run-lock.ts";
import { readInstallRecord, planService, digest } from "./host-install-record.ts";
import { antigravityRecordMatches } from "./install-antigravity.ts";
import { requiredHostServices } from "./host-install-services.ts";
import { checkHostReadiness } from "./host-install-readiness.ts";
import { inspectGatewayContainers } from "./model-gateway-install.ts";
import { checkLocalGatewayKey, checkSetupGateway, localSetupGateway, setupGatewayTools, type SetupDockerContext } from "./setup-gateway-runtime.ts";
import { ADD_ACCOUNTS_WITH, ADD_GEMINI_KEY_WITH, createGeminiSettingWarner } from "./model-gateway-record.ts";
import { prepareHostInstallConfig, runInstall } from "./install.ts";
import { herdrResumeLines } from "./install-herdr-lanes.ts";
import type { HostInstallContext, HostInstallRequest } from "./install-types.ts";
import type { InstallRecord } from "./host-install-record.ts";
import { setupHostnames, type SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupCheck } from "./setup-runner.ts";
import type { SetupHostRuntime, HostReachabilityCheck } from "./setup-host-types.ts";
import { publicSetupFailureReason, setupCommandName, setupInstallFailure } from "./setup-types.ts";
import { bindInstallProgress, installWait, timeInstallOperation } from "./install-progress.ts";
import { createSetupCommandRunner, createSetupCliResolver } from "./setup-command-runner.ts";
import { captureLoggedToolProcess } from "./setup-tool-process.ts";
import { LEGACY_CORPUS_CHANGED, recheckLegacyCorpus, type LegacySetup } from "./corpus-older-install.ts";
import { windowsHostLauncherCurrent } from "./windows-host-launcher.ts";
import { windowsUserEnvironment } from "./windows-user-environment.ts";
import type { WebhookRouteDecision } from "./webhook-route-plan.ts";
import { classifyKeptTakeover } from "./install-shared-types.ts";

const unknown = (): SetupCheck => ({ state: "unknown", reason: "Cannot verify the host install." });
const conflict = (reason = "Host install settings or services differ."): SetupCheck => ({ state: "conflicting", reason });
const legacyConflict = (error: unknown): boolean => error instanceof Error && error.message === LEGACY_CORPUS_CHANGED;

async function checkEmptyHost(request: HostInstallRequest, context: HostInstallContext, paths: HostPaths, manager: ServiceManager, resuming: boolean): Promise<SetupCheck> {
  const names = ["sidecar", "herdr", "connector", "tunnel", ...(request.modelGatewayMachine === undefined ? [] : ["relay"])];
  for (const name of names) {
    const target = context.platform === "win32" ? { kind: "windows-task" as const, taskName: `${context.servicePrefix}${name}`.toLowerCase() } : { kind: "launchd" as const, label: `${context.servicePrefix}${name}` };
    const state = await manager.inspect(target);
    if (state.status === "unreadable") return unknown();
    if (state.status !== "absent") return conflict("Host services exist without an owned configuration.");
  }
  if (resuming) return { state: "absent" };
  if (await readOptionalText(paths.recordPath) !== undefined || await readOptionalText(paths.publisherConfigPath) !== undefined) return conflict("Host records exist without an owned configuration.");
  return { state: "absent" };
}

async function checkHostServices(manager: ServiceManager, services: Awaited<ReturnType<typeof requiredHostServices>>, record: InstallRecord, signal: AbortSignal, restartHerdr: boolean): Promise<SetupCheck> {
  let absent = false;
  const problems: string[] = [];
  for (const service of services) {
    signal.throwIfAborted();
    const state = await manager.inspect(service.spec.target);
    if (state.status === "unreadable") return unknown();
    if (state.status === "present" && record.services[serviceName(service.spec.target)] === undefined) return conflict("Host service ownership is missing.");
    const planned = await planService(manager, service.spec, service.digest, record, false, problems, undefined, restartHerdr);
    if (planned === undefined || problems.length > 0) return conflict(problems.find(problem => problem.startsWith("Antigravity:")) ?? `Host service ${serviceName(service.spec.target)} differs from the install record.`);
    if (planned.operation !== "skip") absent = true;
  }
  return { state: absent || !antigravityRecordMatches(record, services) ? "absent" : "done-and-ours" };
}

export async function checkSetupHost(request: HostInstallRequest, context: HostInstallContext, signal: AbortSignal, retireSignIns = false, resuming = false): Promise<SetupCheck> {
  try {
    signal.throwIfAborted();
    if (context.host?.legacySetup !== undefined) await recheckLegacyCorpus(context.environment, context.host.legacySetup.expected);
    validateHostFlags(request);
    const paths = resolveHostInstallPaths(context.environment, request.nodeId);
    let measurements: Readonly<NativeFileMeasurements> | undefined;
    let path = "unreadable";
    const readConfig = async () => {
      const text = await readProtectedText(paths.configPath, { platform: context.platform });
      path = text === undefined ? "missing" : "present";
      return text;
    };
    const configText = await timeInstallOperation(context, "host check: protected config read", () => context.phases?.record === undefined ? readConfig()
      : measureNativeFileReads(readConfig, (reading) => { measurements = reading; }), () => ` path=${path} native=${JSON.stringify(measurements)}`);
    const manager = context.host?.manager ?? (context.platform === "win32"
      ? createWindowsTaskServiceManager({ launcherDirectory: join(paths.cairnState, "launchers"), ...(context.host?.runTool === undefined ? {} : { runTool: context.host.runTool }) })
      : createCairnLaunchdManager(context.host?.runTool === undefined ? {} : { runTool: context.host.runTool }, context.servicePrefix));
    if (configText === undefined) return await checkEmptyHost(request, context, paths, manager, resuming);
    const parsed = configSchema.safeParse(JSON.parse(configText));
    if (!parsed.success) return conflict();
    return await checkInstalledHost(request, context, paths, configText, parsed.data, manager, signal, retireSignIns);
  } catch (error) { return legacyConflict(error) ? conflict(LEGACY_CORPUS_CHANGED) : { state: "unknown", reason: publicSetupFailureReason(error, "Cannot verify the host install.") }; }
}

async function checkGatewayContainers(request: HostInstallRequest, context: HostInstallContext, stateDirectory: string, record: InstallRecord, signal: AbortSignal): Promise<SetupCheck | undefined> {
  if (request.modelGatewayMachine !== request.nodeId) return undefined;
  // The install finishes a removal begun with --overwrite.
  if (record.modelGateway?.removingGemini === true) return { state: "absent" };
  const reading = await inspectGatewayContainers({ adapter: context.docker, stateDirectory, record, kinds: request.modelGatewayKinds ?? [], signal,
    planOverride: context.modelGatewayRuntime?.plan, clock: context.clock });
  return reading.state === "done-and-ours" ? undefined : reading;
}

async function checkedHerdr(request: HostInstallRequest, context: HostInstallContext, manager: ServiceManager) {
  return request.herdr === undefined && request.restartHerdr !== true ? recordedHerdr(context, () => manager) : undefined;
}

function checkedHerdrProgram(request: HostInstallRequest, context: HostInstallContext, recorded: Awaited<ReturnType<typeof checkedHerdr>>,
  lookup: Readonly<{ found: false } | { found: true; directory: string }>): string | undefined {
  if (request.herdr !== undefined || recorded?.state === "kept") return request.herdr ?? (recorded as { program: string }).program;
  if (!lookup.found) return undefined;
  return context.platform === "win32" ? win32.join(lookup.directory, "herdr.exe") : join(lookup.directory, "herdr");
}

function checkedCloudflaredProgram(
  request: HostInstallRequest,
  context: HostInstallContext,
  lookup: Readonly<{ found: false } | { found: true; directory: string }>,
  requiresCloudflared: boolean,
): { found: boolean; program: string | undefined } {
  if (!requiresCloudflared) return { found: true, program: undefined };
  if (request.cloudflared !== undefined) return { found: true, program: request.cloudflared };
  if (!lookup.found) return { found: false, program: undefined };
  const pathsFor = context.platform === "win32" ? win32 : { join };
  return { found: true, program: pathsFor.join(lookup.directory, context.platform === "win32" ? "cloudflared.exe" : "cloudflared") };
}

function checkedTunnelService(text: string | undefined, program: string | undefined): Readonly<{ text: string; program: string }> | "missing-program" | undefined {
  if (text === undefined) return undefined;
  return program === undefined ? "missing-program" : { text, program };
}

async function checkInstalledHost(request: HostInstallRequest, context: HostInstallContext, paths: HostPaths, configText: string, config: CairnConfig, manager: ServiceManager, signal: AbortSignal, retireSignIns: boolean): Promise<SetupCheck> {
    if (await hostCutoverPending(paths)) return { state: "absent" };
    const problems: string[] = [];
    const plan = await planHostConfig(request, { ...context, ...context.host }, paths, problems);
    if (plan === undefined || problems.length > 0) return conflict(problems.join("; ") || "Host configuration differs from the saved answers.");
  await verifyLegacyHostPlan({ ...context, ...context.host }, plan);
    const record = await readInstallRecord(paths.recordPath, problems);
    if (problems.length > 0 || record.member !== undefined) return conflict("Host install record is invalid.");
    if (hostInstallMode(config) !== hostInstallMode(plan.config)) return { state: "absent" };
    const resolver = context.host?.resolveCli ?? (context.platform === "win32" ? createWindowsAgentCliResolver() : resolveAgentCliInLoginShell);
    const recorded = await checkedHerdr(request, context, manager);
    if (recorded?.state === "broken") return conflict(recorded.reason);
    const herdrLookup = recorded === undefined ? await resolver("herdr") : { found: false as const };
    const requiresCloudflared = expectedHostCompletion(plannedHostMode(request, hostInstallMode(config))).requiresCloudflared;
    const tunnelLookup = requiresCloudflared && request.cloudflared === undefined ? await resolver("cloudflared") : { found: false as const };
    const herdr = checkedHerdrProgram(request, context, recorded, herdrLookup);
    const cloudflared = checkedCloudflaredProgram(request, context, tunnelLookup, requiresCloudflared);
    if (herdr === undefined || !cloudflared.found) return unknown();
    const tunnel = checkedTunnelService(plan.tunnelText, cloudflared.program);
    if (tunnel === "missing-program") return unknown();
    const services = await requiredHostServices(config, configText, tunnel, paths, { ...context, ...context.host, resolveCli: resolver }, herdr, problems, record);
    if (problems.length > 0 || services.length === 0) {
      const pairingProblem = problems.find(problem => problem.startsWith("Antigravity:"));
      return pairingProblem === undefined ? unknown() : { state: "unknown", reason: pairingProblem };
    }
    const currentTunnel = await readOptionalText(paths.tunnelConfigPath);
    if (currentTunnel !== undefined && currentTunnel !== plan.tunnelText && digest(currentTunnel) !== record.tunnelDigest) return conflict("Host tunnel configuration was changed.");
    const checked = await checkHostServices(manager, services, record, signal, request.restartHerdr === true);
    if (checked.state !== "done-and-ours") return checked;
    if (!isDeepStrictEqual(JSON.parse(configText), JSON.parse(plan.configText)) || currentTunnel !== plan.tunnelText
      || plan.priorPublisherText === undefined || !isDeepStrictEqual(JSON.parse(plan.priorPublisherText), JSON.parse(plan.publisherText))) return { state: "absent" };
    const gateway = await checkGatewayContainers(request, context, paths.cairnState, record, signal);
    const result = gateway ?? await checkReadiness(request, context, paths, config, record, manager, services, signal);
    if (retireSignIns && result.state === "done-and-ours" && config.sidecar.access?.operatorEmail !== undefined)
      await retrySignInRetirement(paths, configText, config, context.warn ?? context.print ?? console.warn, hostWriteOperations({ platform: context.platform }));
    return result;
}

async function retrySignInRetirement(paths: HostPaths, configText: string, config: CairnConfig, warn: (line: string) => void, operations: HostInstallContext["writeOperations"]): Promise<void> {
  const lock = await tryTakeRunLock(paths.lockPath, "retire local sign-ins");
  if (lock.kind !== "held") return;
  try {
    if (!await hostCutoverPending(paths) && await readOptionalText(paths.configPath) === configText) await retireLocalHostSignIns(config, paths, warn, operations);
  } catch (error) { warn(`Could not retire local sign-ins (${error instanceof Error ? error.name : "unknown error"}).`); }
  finally { lock.lock.release(); }
}

async function checkReadiness(request: HostInstallRequest, context: HostInstallContext, paths: HostPaths, config: CairnConfig, record: InstallRecord, manager: ServiceManager,
  services: Awaited<ReturnType<typeof requiredHostServices>>, signal: AbortSignal): Promise<SetupCheck> {
    const ready = await (context.host?.readiness ?? checkHostReadiness)({ config, agentKinds: record.agentKinds ?? [], manager,
      // The relay name exists only after connect creates its DNS record.
      services: services.map((service) => service.spec), logDirectory: paths.logDirectory, print: () => undefined, relayMustResolve: request.tunnelId !== undefined });
    signal.throwIfAborted();
    return ready.ready ? { state: "done-and-ours" } : { state: "unknown", reason: "Host services are not ready." };
}

export async function checkSetupHostConfig(request: HostInstallRequest, context: HostInstallContext, signal: AbortSignal): Promise<SetupCheck> {
  try {
    const paths = resolveHostInstallPaths(context.environment, request.nodeId);
    const problems: string[] = [];
    const record = await readInstallRecord(paths.recordPath, problems);
    if (problems.length > 0) return conflict("Host install record is invalid.");
    const takeover = classifyKeptTakeover(context.keptGatewayDigest, record);
    const resuming = context.keptGatewayDigest !== undefined && (takeover.kind === "in-progress" || takeover.kind === "retiring");
    if (record.admissions?.some(attempt => attempt.blocking)) return { state: "absent" };
    const text = await readProtectedText(paths.configPath, { platform: context.platform });
    if (resuming && takeover.marker.phase === "swept" && text !== undefined) {
      const config = configSchema.safeParse(JSON.parse(text)).data;
      if (config?.daemon.nodeId !== request.nodeId) return conflict();
      const publisherText = await readProtectedText(paths.publisherConfigPath, { platform: context.platform });
      if (publisherText === undefined) return { state: "absent" };
      const publisher = parseCorpusConfig(publisherText);
      if (publisher === null || publisher.remoteUrl !== undefined || publisher.canonical.host !== shortHostname()) return { state: "absent" };
      await verifyCommittedHostConfigs(paths, text, publisherText);
      return { state: "done-and-ours" };
    }
    const installed = await checkSetupHost(request, context, signal, false, resuming);
    if (installed.state !== "absent") return installed;
    if (text === undefined) return installed;
    const plan = await planHostConfig(request, { ...context, ...context.host }, paths, problems);
    signal.throwIfAborted();
    if (plan === undefined || problems.length > 0) return conflict(problems.join("; ") || "Host configuration differs from the saved answers.");
    const tunnel = await readOptionalText(paths.tunnelConfigPath);
    return { state: isDeepStrictEqual(JSON.parse(text), JSON.parse(plan.configText)) && tunnel === plan.tunnelText
      && plan.priorPublisherText !== undefined && isDeepStrictEqual(JSON.parse(plan.priorPublisherText), JSON.parse(plan.publisherText)) ? "done-and-ours" : "absent" };
  } catch (error) { return legacyConflict(error) ? conflict(LEGACY_CORPUS_CHANGED) : { state: "unknown", reason: publicSetupFailureReason(error, "Cannot verify the host config.") }; }
}

type HostSetupContext = SetupDockerContext & Readonly<{
  keptGatewayDigest?: string | null | undefined;
  deferLauncher?: boolean;
  herdrResume?: HerdrResumeIssue[];
}>;

async function checkInstalledLauncher(services: Promise<SetupCheck>, { platform, environment, repositoryRoot, deferLauncher }: HostSetupContext, nodeId: string): Promise<SetupCheck> {
  const reading = await services;
  if (reading.state !== "done-and-ours" || platform !== "win32") return reading;
  if (deferLauncher) {
    const problems: string[] = [];
    const record = await readInstallRecord(resolveHostInstallPaths(environment, nodeId).recordPath, problems);
    if (problems.length > 0) return conflict("Host install record is invalid.");
    return record.releaseLink?.intended != null ? { state: "absent" } : reading;
  }
  try { return await windowsHostLauncherCurrent(environment, repositoryRoot) ? reading : { state: "absent" }; }
  catch { return { state: "unknown", reason: "Cannot verify the Cairn launcher. Rerun the install." }; }
}

/** New DNS records can take minutes to reach the local resolver, which may still cache a "does not exist" answer. */
interface HostNameWait {
  readonly lookup: (hostname: string) => Promise<unknown>;
  readonly wait: (milliseconds: number, signal: AbortSignal) => Promise<unknown>;
  readonly now: () => number;
  readonly pollMilliseconds: number;
  readonly ceilingMilliseconds: number;
}
export const HOST_NAME_WAIT_MILLISECONDS = 30 * 60_000;
const hostNameWait: HostNameWait = { lookup: (hostname) => lookup(hostname), wait: (milliseconds, signal) => sleep(milliseconds, undefined, { signal }),
  now: () => performance.now(), pollMilliseconds: 5_000, ceilingMilliseconds: HOST_NAME_WAIT_MILLISECONDS };
const notResolvedYet = (error: unknown): boolean => error instanceof Error && "code" in error && (error.code === "ENOTFOUND" || error.code === "EAI_AGAIN");

/** False when a configured host name still does not resolve at the ceiling; other lookup errors are left to the reachability check. */
export async function waitForHostNames(answers: SetupAnswers, signal: AbortSignal, names = hostNameWait): Promise<boolean> {
  if (answers.cloudflare === undefined) return true;
  const hostnames = setupHostnames(answers.cloudflare);
  const deadline = names.now() + names.ceilingMilliseconds;
  for (;;) {
    signal.throwIfAborted();
    const results = await Promise.all(hostnames.map((hostname) => names.lookup(hostname).then(() => true, (error: unknown) => !notResolvedYet(error))));
    if (results.every(Boolean)) return true;
    if (names.now() + names.pollMilliseconds > deadline) return false;
    await names.wait(names.pollMilliseconds, signal);
  }
}

async function hostNameMissing(hostnames: readonly string[], lookup: HostNameWait["lookup"]): Promise<boolean> {
  for (const hostname of hostnames) {
    try { await lookup(hostname); }
    catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOTFOUND") return true; }
  }
  return false;
}

export async function checkHostReachability(answers: SetupAnswers, request: HostInstallRequest, signal: AbortSignal, fetcher = fetch, connector = preflightAdmission, names = { ...hostNameWait, ceilingMilliseconds: 0 }): Promise<HostReachabilityCheck> {
  if (answers.role !== "host" || answers.cloudflare === undefined) return conflict();
  try {
    if (!await waitForHostNames(answers, signal, names)) {
      if (await hostNameMissing(setupHostnames(answers.cloudflare), names.lookup)) return { state: "absent", cloudflareMissing: true };
      return { state: "unknown", reason: "Cannot resolve the host names." };
    }
    const response = await fetcher(`https://${answers.cloudflare.browserHostname}`, { redirect: "manual", signal });
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (![302, 303, 307].includes(response.status) || location === null) {
      // An unprotected browser response indicates missing Access; a server error does not.
      if (response.ok || response.status === 404) return { state: "absent", cloudflareMissing: true };
      return response.status >= 500 ? { state: "unknown", reason: "Cannot reach the host through Cloudflare." } : { state: "absent" };
    }
    if (location.includes("#")) return conflict("Access redirect does not match this application.");
    const prefix = `https://${request.accessTeamDomain}/cdn-cgi/access/login/${answers.cloudflare.browserHostname}?`;
    const audiences = new URLSearchParams(location.slice(prefix.length)).getAll("kid");
    if (request.accessTeamDomain === undefined || !location.startsWith(prefix) || request.accessAudienceTag === undefined || audiences.length !== 1 || audiences[0] !== request.accessAudienceTag) return conflict("Access redirect does not match this application.");
    const ready = await connector({ url: answers.destination.uplinkUrl, signal });
    signal.throwIfAborted();
    return ready ? { state: "done-and-ours" } : { state: "absent" };
  } catch { return { state: "unknown", reason: "Cannot reach the host through Cloudflare." }; }
}

function localGatewayInstall({ adapter, signal }: ReturnType<typeof setupGatewayTools>): Pick<HostInstallContext, "docker" | "modelGatewayRuntime"> {
  return { docker: adapter, modelGatewayRuntime: { signal } };
}

function setupInstallContext(context: HostSetupContext, print: (line: string) => void, legacySetup?: LegacySetup): HostInstallContext {
  return { ...context, servicePrefix: HOST_INSTALL_SERVICE_PREFIX, runningNodeVersion: process.versions.node,
    progress: bindInstallProgress(), print, warn: print, host: { guidedSetup: true, deferLauncher: context.deferLauncher === true,
      ...(legacySetup === undefined ? {} : { legacySetup }) } };
}

/** Plans, without writing, the install config this request would write, and returns the webhook route decision over it. */
export async function planSetupWebhookRoute(context: SetupDockerContext, request: HostInstallRequest, legacySetup?: LegacySetup): Promise<WebhookRouteDecision> {
  const problems: string[] = [];
  const plan = await planHostConfig(request, setupInstallContext(context, () => undefined, legacySetup), resolveHostInstallPaths(context.environment, request.nodeId), problems, "webhook");
  return plan === undefined ? { refused: problems.join("; ") || "Cannot plan the host config." } : plan.webhookRoute;
}

export function createSetupHostRuntime(context: HostSetupContext, print: (line: string) => void, operations: {
  install?: typeof runInstall; gatewayCheck?: typeof checkSetupGateway; keyCheck?: typeof checkLocalGatewayKey;
  hostCheck?: typeof checkSetupHost; clock?: AdmissionClock; prepare?: typeof prepareHostInstallConfig;
} = {}, legacySetup?: LegacySetup): SetupHostRuntime {
  const printInstall = (line: string): void => {
    if (!line.includes(ADD_ACCOUNTS_WITH) && !line.startsWith(ADD_GEMINI_KEY_WITH) && !line.startsWith("Sidecar passphrase:") && !line.startsWith("stdout is not a terminal; the sidecar passphrase")) print(line);
  };
  const installContext = setupInstallContext(context, printInstall, legacySetup);
  let keptGatewayDigest = context.keptGatewayDigest;
  let completedTakeover: HostInstallRequest | undefined;
  const commandOptions = (signal: AbortSignal): Pick<HostInstallContext, "host" | "hostAdmission"> => {
    const toolContext = { ...context, signal, architecture: process.arch };
    const runTool = createSetupCommandRunner(toolContext);
    return { hostAdmission: { command: async (program, args, input) => {
      const result = await captureLoggedToolProcess(toolContext, program, args, context.environment, input === undefined ? {} : { input });
      return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    } }, host: { ...installContext.host, signal, ...(context.herdrResume === undefined ? {} : { herdrResume: context.herdrResume }), runTool, resolveCli: createSetupCliResolver(toolContext, context.answers.agents), windowsTokenRunner: runTool,
      keyRunner: args => runTool("ssh-keygen", args) } };
  };
  const isLocal = (request: HostInstallRequest) => request.modelGatewayMachine === request.nodeId;
  const command = setupCommandName(context.platform, context.deferLauncher);
  const install: SetupHostRuntime["install"] = async (request, ready, signal, phases) => {
      signal.throwIfAborted();
      const outcome = await (operations.install ?? runInstall)(request, { ...installContext, keptGatewayDigest, ...commandOptions(signal), onHostReady: ready, userEnvironment: windowsUserEnvironment, ...(phases === undefined ? {} : { phases }),
        ...(isLocal(request) ? localGatewayInstall(setupGatewayTools(context, signal)) : {}) });
      herdrResumeLines(outcome.herdrResume).forEach(printInstall);
      signal.throwIfAborted();
      if (outcome.status !== "written") throw setupInstallFailure(outcome, command);
      if (keptGatewayDigest !== undefined) completedTakeover = request;
      keptGatewayDigest = undefined;
  };
  const warnSetting = createGeminiSettingWarner(command, printInstall);
  const readGateway = async (request: HostInstallRequest, signal: AbortSignal): Promise<SetupCheck> => {
    if (keptGatewayDigest !== undefined) return { state: "absent" };
    const reading = await installWait({ ...installContext, signal }, "checking gateway readiness", admissionClock,
      endLine => (operations.gatewayCheck ?? checkSetupGateway)(context, request, signal, warnSetting(endLine)));
    return reading.state === "absent" && isDeepStrictEqual(request, completedTakeover)
      ? conflict("The taken-over gateway is not ready. Check its container and retry setup.") : reading;
  };
  const local = (request: HostInstallRequest) => localSetupGateway({ command, wait: installContext, clock: operations.clock ?? admissionClock,
    read: (signal) => readGateway(request, signal), readKey: (signal) => (operations.keyCheck ?? checkLocalGatewayKey)(context, signal) });
  const gateway: NonNullable<SetupHostRuntime["gateway"]> = {
    check: (request, signal) => isLocal(request) ? local(request).check(signal) : readGateway(request, signal),
    finish: (request, installMissing, signal) => local(request).finish(installMissing, signal),
  };
  return {
    gateway,
    check: (request, signal, phases) => isDeepStrictEqual(request, completedTakeover) ? Promise.resolve({ state: "done-and-ours" })
      : keptGatewayDigest !== undefined ? Promise.resolve({ state: "absent" }) : checkInstalledLauncher(installWait({ ...installContext, signal }, "checking host installation", admissionClock,
      () => (operations.hostCheck ?? checkSetupHost)(request, { ...installContext, ...commandOptions(signal), ...(phases === undefined ? {} : { phases }) }, signal, true)), context, request.nodeId),
    checkConfig: (request, signal) => installWait({ ...installContext, signal }, "checking host configuration", admissionClock, () => checkSetupHostConfig(request, { ...installContext, keptGatewayDigest, ...commandOptions(signal) }, signal)),
    prepare: async (request, signal, phases) => {
      signal.throwIfAborted();
      const outcome = await (operations.prepare ?? prepareHostInstallConfig)(request, { ...installContext, keptGatewayDigest, ...commandOptions(signal), ...(phases === undefined ? {} : { phases }),
        ...(isLocal(request) ? localGatewayInstall(setupGatewayTools(context, signal)) : {}) });
      signal.throwIfAborted();
      if (outcome.status !== "written") throw setupInstallFailure(outcome, setupCommandName(context.platform, context.deferLauncher));
    },
    install,
    reachable: (answers, request, signal) => installWait({ ...installContext, signal }, "checking host connection", admissionClock, () => checkHostReachability(answers, request, signal)),
    namesResolve: (answers, signal) => installWait({ ...installContext, signal }, "waiting for host names", admissionClock, () => waitForHostNames(answers, signal)),
  };
}
