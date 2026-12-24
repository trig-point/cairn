import { windowsUserEnvironment } from "./windows-user-environment.ts";
import type { ToolRunner } from "@cairn/host-service";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command-limits.ts";
import { SYSTEM_TOOL_CLOCK } from "./herdr-signing/mac-tools.ts";
import { resolveMemberInstallPaths } from "@cairn/contract/install-config";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { configSchema, parseExistingConfig, readReleaseBuild, resolveConfigFilePath } from "@cairn/contract/config";
import { effectiveMemberConfigText, parseEffectiveMemberConfigText } from "./member-config-render.ts";
import { parseMachineCredential } from "@cairn/contract/fleet";
import { fleetGatewayCaPath, fleetModeRecordPath, readFleetModeRecord, readGatewayCaFile } from "@cairn/sidecar/registry-install";
import { windowsTaskAssetHealthy } from "@cairn/host-service";
import { takeSetupAdmissionWait, waitForAdmissionLock } from "./member-handoff-guard.ts";
import { readProtectedText } from "./admission-files.ts";
import { admissionClock, probeAdmission, checkAdmission, type AdmissionResult, type AdmissionProbeInputs } from "./admission-probe.ts";
import { canonicalMemberUplink, planMemberConfig, preflightMemberPrograms, type MemberConfigPlan } from "./member-install-config.ts";
import { antigravityRecordMatches } from "./install-antigravity.ts";
import { memberServiceTarget, planMemberServices } from "./member-install-services.ts";
import { resolveMemberRegistryHelper, runMemberInstall, resolveMemberContext } from "./install-member.ts";
import { decideMemberGateway, gatewayClientPorts, memberGatewayBlock, withGatewayClientPorts, type MemberGatewayDecision } from "./fleet-model-gateway.ts";
import { digest, type ServicePlan } from "./host-install-record.ts";
import type { MemberInstallContext, MemberInstallOptions, MemberInstallRequest, ResolvedMemberContext } from "./member-install-types.ts";
import type { InstallOutcome } from "./install-types.ts";
import type { SetupCheck, SetupContext } from "./setup-runner.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { CorpusInvocation } from "./corpus-launch.ts";
import { MuxSession, systemRestartClock } from "./corpus-restart-control.ts";
import { checkSetupGateway, type SetupDockerContext } from "./setup-gateway-runtime.ts";
import { bindInstallProgress, installWait } from "./install-progress.ts";
import { publicSetupFailureReason, SetupStepFailed } from "./setup-types.ts";
import { checkLegacySnapshots, removeLegacySnapshots } from "./member-legacy-snapshots.ts";
import { createSetupCommandRunner, createSetupCliResolver, createLoggedSetupBrowser } from "./setup-command-runner.ts";
import { withOutsideCommandStep, runOutsideCommand, withOutsideCommands } from "./outside-command.ts";

export interface SetupMemberRuntime {
  readCorpus(signal: AbortSignal): Promise<SetupCheck>;
  readGatewayAccounts?(signal: AbortSignal): Promise<SetupCheck>;
  check(request: MemberInstallRequest, signal: AbortSignal): Promise<SetupCheck>;
  withAdmissionWait?<Value>(this: void, request: MemberInstallRequest, signal: AbortSignal, wait: () => Promise<Value>): Promise<Value>;
  admission(request: MemberInstallRequest, signal: AbortSignal): Promise<SetupCheck>;
  install(request: MemberInstallRequest, signal: AbortSignal, print: (line: string) => void, waitForApproval?: MemberInstallOptions["waitForApproval"]): Promise<InstallOutcome>;
  legacySnapshots(print: (line: string) => void): Promise<SetupCheck>;
  removeLegacySnapshots(signal: AbortSignal, print: (line: string) => void): Promise<void>;
}
const unknown = (): SetupCheck => ({ state: "unknown", reason: "Cannot check the member install." });
const conflict = (reason = "Member configuration or ownership differs."): SetupCheck => ({ state: "conflicting", reason });

async function readMemberCorpus(invocation: CorpusInvocation, cwd: string, signal: AbortSignal): Promise<{ text: string; isError: boolean }> {
  signal.throwIfAborted();
  let failure: Error | undefined;
  const session = new MuxSession(invocation, cwd, error => { failure ??= error; });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= session.close(systemRestartClock, 0);
  const abort = () => { void close(); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    await session.initialize();
    const reply = await session.request("tools/call", { name: "aidb_search", arguments: { query: ".", regex: true, limit: 1 } }) as
      { content?: { text?: unknown }[]; isError?: boolean } | null;
    const text = reply?.content?.[0]?.text;
    return { text: typeof text === "string" ? text : "", isError: reply?.isError === true };
  } catch (error) {
    throw failure ?? error;
  } finally {
    signal.removeEventListener("abort", abort);
    await close();
  }
}

export async function checkSetupMemberCorpus(context: SetupContext<SetupAnswers>, signal: AbortSignal,
  read = readMemberCorpus): Promise<SetupCheck> {
  const host = context.answers.destination.hostNodeId;
  try {
    signal.throwIfAborted();
    const path = resolveConfigFilePath(context.environment);
    const text = await readProtectedText(path, { platform: context.platform });
    if (text === undefined) return { state: "unknown", reason: "Member configuration is missing." };
    const config = parseExistingConfig(text, path);
    if (config.daemon.nodeId !== context.answers.nodeId || config.corpus.canonicalNodeId !== host || host === config.daemon.nodeId) {
      return { state: "conflicting", reason: "Member corpus host differs." };
    }
    const command = config.connector?.corpusMcpHost;
    if (command === undefined) return { state: "unknown", reason: "Member corpus MCP launch is missing." };
    const env = Object.fromEntries(Object.entries(context.environment).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const invocation = { command: command.nodePath, args: [command.serverPath], env };
    const { value: reply } = await withOutsideCommands(context, () => runOutsideCommand({ ...context, signal },
      { tool: invocation.command, arguments: invocation.args, identity: ["member MCP", "aidb_search"], kind: "network" },
      async (incoming, record) => {
        try {
          const value = await read(invocation, context.repositoryRoot, incoming);
          record({ exitCode: value.isError || value.text.trim() === "" ? 1 : 0,
            stderr: value.isError ? "Member corpus read refused." : value.text.trim() === "" ? "Member corpus answer missing." : "" });
          return value;
        } catch (error) {
          // MCP errors can contain corpus text; the runner retains OS codes beside this safe session diagnostic.
          record({ exitCode: null, stderr: incoming.aborted ? "Member MCP session cancelled." : "Member MCP session failed." });
          throw error;
        }
      }))
      .catch(error => { throw new SetupStepFailed(`host-unreachable: ${host}`, { cause: error }); });
    signal.throwIfAborted();
    const refusal = reply.isError ? /^\[([\w-]+)\]/u.exec(reply.text)?.[1] : undefined;
    if (refusal !== undefined) return { state: "unknown", reason: `${refusal}: ${host}` };
    if (reply.isError || reply.text.trim() === "") return { state: "unknown", reason: `Corpus read failed on host ${host}.` };
    return { state: "done-and-ours" };
  } catch (error) {
    signal.throwIfAborted();
    return { state: "unknown", reason: publicSetupFailureReason(error, `Cannot read corpus on host ${host}.`) };
  }
}

async function checkEmptyMember(plan: MemberConfigPlan, context: ResolvedMemberContext): Promise<SetupCheck> {
  for (const name of ["herdr", "connector"]) {
    const state = await context.manager.inspect(memberServiceTarget(context, name));
    if (state.status === "unreadable") return unknown();
    if (state.status !== "absent" && plan.record.member === undefined) return conflict();
  }
  return { state: "absent" };
}

async function memberAdmission(plan: MemberConfigPlan, context: ResolvedMemberContext, request: MemberInstallRequest, signal: AbortSignal, admissionOnly: boolean): Promise<SetupCheck> {
  const credentialText = await readProtectedText(plan.paths.credentialPath, { platform: context.platform,
    ...(context.windows?.inspectNative === undefined ? {} : { inspect: context.windows.inspectNative }),
  });
  if (credentialText === undefined) return conflict();
  let credential;
  try { credential = parseMachineCredential(JSON.parse(credentialText)); } catch { return conflict(); }
  if (credential.nodeId !== plan.nodeId) return conflict();
  if (plan.record.member?.retainedAdmission !== undefined) {
    const saved = configSchema.parse(plan.config).connector?.modelGateway;
    if (portsPending(saved, request.gatewayClientPorts)) return { state: "absent" };
    return admissionOnly ? unknown() : { state: "done-and-ours" };
  }
  const connector = configSchema.parse(plan.config).connector;
  if (connector === undefined) return conflict();
  const admitted = await (context.admission ?? probeAdmission)({ url: plan.uplinkUrl, nodeId: plan.nodeId, secret: credential.secret,
    forkCommit: connector.daemon.forkCommit, daemonProtocolVersion: connector.daemon.protocolVersion, signal,
    build: readReleaseBuild(join(context.repositoryRoot, "packages/connector/dist"), () => undefined),
    ...(context.socket === undefined ? {} : { socket: context.socket }), ...(context.clock === undefined ? {} : { clock: context.clock }),
  });
  signal.throwIfAborted();
  if (admitted.kind === "revoked") return { state: "conflicting", reason: "This member was revoked on the host." };
  if (admitted.kind === "denied") return { state: "absent" };
  if (admitted.kind !== "admitted") return admissionOnly ? { state: "absent" } : unknown();
  if (admitted.nodeId !== plan.nodeId) return conflict();
  const gateway = decideMemberGateway(admitted.modelGateway, request.modelGateway === true, plan.nodeId);
  if (gateway.kind === "refuse") return { state: "conflicting", reason: gateway.reason };
  return admissionOnly ? { state: "done-and-ours" } : checkAppliedMember(plan, admitted, gateway, request.gatewayClientPorts);
}

function portsPending(block: Parameters<typeof withGatewayClientPorts>[0], requested: MemberInstallRequest["gatewayClientPorts"]): boolean {
  return !isDeepStrictEqual(block, withGatewayClientPorts(block, requested));
}

// With no gateway named, the install can only change a port the saved client route already has.
function checkKeptRoute(block: Parameters<typeof gatewayClientPorts>[0], requested: MemberInstallRequest["gatewayClientPorts"]): SetupCheck {
  const saved = gatewayClientPorts(block);
  const unroutable = Object.entries(requested ?? {}).find(([kind]) => saved[kind as keyof typeof saved] === undefined);
  if (unroutable !== undefined) return { state: "conflicting",
    reason: `Gateway port ${unroutable[1]} not applied: the host names no gateway. Run cairn setup on the host, then rerun here.` };
  return portsPending(block, requested) ? { state: "absent" } : { state: "done-and-ours" };
}

function checkAppliedMember(plan: MemberConfigPlan, admitted: Extract<AdmissionResult, { kind: "admitted" }>,
  gateway: Exclude<MemberGatewayDecision, { kind: "refuse" }>, ports: MemberInstallRequest["gatewayClientPorts"]): SetupCheck {
  const config = configSchema.parse(plan.config);
  const connector = config.connector;
  if (connector === undefined) return conflict();
  if (admitted.canonicalCorpusNodeId !== undefined && admitted.canonicalCorpusNodeId !== plan.nodeId && config.corpus.canonicalNodeId !== admitted.canonicalCorpusNodeId) return { state: "absent" };
  const mode = readFleetModeRecord(fleetModeRecordPath(connector.paths.stateRoot));
  if (mode.kind === "invalid") return unknown();
  if (mode.kind === "record" && mode.record.mode === "pending") {
    if (gateway.kind === "keep" && mode.record.gatewayNodeId !== undefined) return { state: "conflicting", reason: `Spawns held for gateway ${mode.record.gatewayNodeId}; the host names no gateway.` };
    return { state: "absent" };
  }
  if (gateway.kind === "keep") return checkKeptRoute(connector.modelGateway, ports);
  const record = gateway.kind === "own-logins" ? { mode: "own-logins" }
    : { mode: "gateway", gatewayNodeId: gateway.kind === "client" ? gateway.gatewayNodeId : plan.nodeId, relayUrl: gateway.relayUrl };
  if (mode.kind !== "record" || !isDeepStrictEqual(mode.record, record)) return { state: "absent" };
  if (!isDeepStrictEqual(connector.modelGateway, memberGatewayBlock(gateway, plan.paths.cairnState, { ...gatewayClientPorts(plan.config.connector?.modelGateway), ...ports },
    plan.config.connector?.modelGateway?.dockerHost))) return { state: "absent" };
  if (gateway.kind === "client" && gateway.claudeCa !== undefined) {
    const ca = readGatewayCaFile(fleetGatewayCaPath(plan.paths.cairnState));
    if (ca?.gatewayNodeId !== gateway.gatewayNodeId || ca.bundle !== gateway.claudeCa) return { state: "absent" };
  }
  return { state: "done-and-ours" };
}

async function checkMemberServices(plan: MemberConfigPlan, context: ResolvedMemberContext, services: readonly ServicePlan[], text: string): Promise<SetupCheck> {
  if (plan.record.memberApplication?.pending !== false || plan.record.memberApplication.configDigest !== digest(text)
    || !antigravityRecordMatches(plan.record, services)) return { state: "absent" };
  if (services.length !== (plan.record.member?.externalHerdr === undefined ? 2 : 1)) return { state: "conflicting", reason: "Member services are missing." };
  for (const service of services) {
    const state = await context.manager.inspect(service.spec.target);
    if (state.status === "unreadable") return unknown();
    if (service.operation !== "skip" || state.status !== "present" || !state.loaded || !state.running || !windowsTaskAssetHealthy(state.definitions, state.assetHealth)) return { state: "absent" };
  }
  if (parseEffectiveMemberConfigText(plan.priorText!, plan.paths.configPath) !== text) return { state: "absent" };
  return { state: "done-and-ours" };
}

async function checkMemberModelRegistry(plan: MemberConfigPlan): Promise<SetupCheck> {
  const { modelRegistry, member } = plan.record;
  if (modelRegistry === "pending") return { state: "absent" };
  if (modelRegistry === "installed" || (modelRegistry === undefined && member?.retainedAdmission !== undefined)) {
    return { state: "done-and-ours" };
  }
  return { state: await resolveMemberRegistryHelper(plan.paths.home) === undefined ? "done-and-ours" : "absent" };
}

export async function checkSetupMember(request: MemberInstallRequest, supplied: MemberInstallContext, signal: AbortSignal,
  admissionOnly = false): Promise<SetupCheck> {
  try {
    signal.throwIfAborted();
    const context = resolveMemberContext(supplied);
    const problems: string[] = [];
    const plan = await planMemberConfig(request, context, problems, { resolvePrograms: !admissionOnly });
    if (plan === undefined || problems.length > 0) return conflict();
    if (plan.priorText === undefined) return await checkEmptyMember(plan, context);
    if (plan.record.member === undefined) return conflict();
    if (admissionOnly) return await memberAdmission(plan, context, request, signal, true);
    const external = plan.record.member.externalHerdr;
    if (request.takeOverHerdr === true && external !== undefined) return { state: "absent" };
    const herdr = await preflightMemberPrograms(external === undefined ? request : { ...request, herdr: external.programPath }, context, problems);
    if (herdr === undefined || problems.length > 0) return unknown();
    const text = effectiveMemberConfigText(plan.config, plan.paths.configPath);
    for (const name of ["herdr", "connector"]) {
      if ((await context.manager.inspect(memberServiceTarget(context, name))).status === "unreadable") return unknown();
    }
    const reading = { uncertain: false };
    const services = await planMemberServices(plan.config, plan.paths, context, context.manager, plan.record, herdr, false, problems, reading);
    if (reading.uncertain) return unknown();
    if (problems.length > 0) return conflict(problems.find(problem => /^(?:Antigravity:|service-|An earlier Herdr take-over)/u.test(problem)));
    const admitted = await memberAdmission(plan, context, request, signal, false);
    if (admitted.state !== "done-and-ours") return admitted;
    const checked = await checkMemberServices(plan, context, services, text);
    return checked.state === "done-and-ours" ? await checkMemberModelRegistry(plan) : checked;
  } catch (error) { signal.throwIfAborted(); return { state: "unknown", reason: publicSetupFailureReason(error, "Cannot check the member install.") }; }
}

export function probeSetupMemberAdmission(inputs: AdmissionProbeInputs, signal: AbortSignal): Promise<AdmissionResult> {
  return (inputs.ceilingMilliseconds === undefined ? probeAdmission : checkAdmission)({
    ...inputs, signal: inputs.signal === undefined ? signal : AbortSignal.any([signal, inputs.signal]),
  });
}

// A fresh step scope and signal, so neither a cancel nor the step's time limit reaches the command.
function uncancelledRunner(tool: Parameters<typeof createSetupCommandRunner>[0]): ToolRunner {
  return (program, args) => {
    const signal = new AbortController().signal;
    return withOutsideCommandStep({ signal, milliseconds: LOCAL_TOOL_HANG_CEILING_MS, clock: SYSTEM_TOOL_CLOCK, now: Date.now },
      () => createSetupCommandRunner({ ...tool, signal })(program, args));
  };
}

export function createSetupMemberRuntime(context: SetupDockerContext, interactive: boolean): SetupMemberRuntime {
  const supplied: MemberInstallContext = { ...context, runningNodeVersion: process.versions.node, progress: bindInstallProgress(), userEnvironment: windowsUserEnvironment,
    member: { guidedSetup: true,
      ...(interactive ? {} : { loginPrompt: () => Promise.resolve("no") }),
    }, stdoutIsTerminal: process.stdout.isTTY === true,
    ...(interactive ? { modelGatewayRuntime: { dashboardBrowser: createLoggedSetupBrowser({ platform: context.platform, environment: context.environment }, process.stdout.isTTY === true) } } : {}),
  };
  const suppliedFor = (signal: AbortSignal): MemberInstallContext => {
    const tool = { ...context, signal, architecture: process.arch };
    const runTool = createSetupCommandRunner(tool);
    return { ...supplied, member: { ...supplied.member, signal, runTool, recoveryTool: uncancelledRunner(tool),
      windows: { tokenRunner: runTool }, keyRunner: args => runTool("ssh-keygen", args),
      resolveCli: createSetupCliResolver(tool, context.answers.agents) } };
  };
  return {
    readGatewayAccounts: signal => installWait({ ...supplied, signal }, "checking gateway accounts", admissionClock, () => checkSetupGateway(context, { role: "host", nodeId: context.answers.nodeId, overwrite: false }, signal)),
    readCorpus: signal => installWait({ ...supplied, signal }, "checking member corpus connection", admissionClock, () => checkSetupMemberCorpus(context, signal)),
    check: (request, signal) => installWait({ ...supplied, signal }, "checking member installation", admissionClock, () => checkSetupMember(request, suppliedFor(signal), signal)),
    async withAdmissionWait(request, signal, wait) {
      const { nodeId, uplinkUrl, reviewResearchHost } = request;
      if (nodeId === undefined || uplinkUrl === undefined || reviewResearchHost === undefined) throw new SetupStepFailed("Cannot verify member admission.");
      const paths = resolveMemberInstallPaths(context.environment, nodeId);
      const text = await readProtectedText(paths.credentialPath, { platform: context.platform });
      const credential = text === undefined ? undefined : parseMachineCredential(JSON.parse(text));
      if (credential?.nodeId !== nodeId) throw new SetupStepFailed("Cannot verify the member admission.");
      const marker = await takeSetupAdmissionWait(context.environment, [nodeId, canonicalMemberUplink(uplinkUrl), reviewResearchHost, credential.secret]);
      try {
        const result = await wait();
        const lock = await waitForAdmissionLock(paths.lockPath, { ...supplied, signal });
        if (lock.kind !== "held") throw new SetupStepFailed("Install is already running.");
        try { marker.release(); } finally { lock.lock.release(); }
        return result;
      } finally { marker.release(); }
    },
    admission: (request, signal) => installWait({ ...supplied, signal }, "checking member admission", admissionClock, () => checkSetupMember(request, suppliedFor(signal), signal, true)),
    install: (request, signal, print, waitForApproval) => {
      signal.throwIfAborted();
      const local = suppliedFor(signal);
      return runMemberInstall(request, { ...local, print, warn: print, member: { ...local.member,
        signal,
        ...(waitForApproval === undefined ? {} : { waitForApproval }),
        admission: inputs => probeSetupMemberAdmission(inputs, signal),
      } });
    },
    legacySnapshots: print => installWait(supplied, "checking old snapshots", admissionClock, endLine => checkLegacySnapshots(resolveMemberContext(supplied), line => { endLine(); print(line); })),
    removeLegacySnapshots: (signal, print) => installWait({ ...supplied, signal }, "removing old snapshots", admissionClock, endLine => removeLegacySnapshots(resolveMemberContext(supplied), signal, line => { endLine(); print(line); })),
  };
}
