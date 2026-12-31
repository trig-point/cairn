import type { RunLock } from "@cairn/host-service";
import { readGatewayMoveRefusal } from "@cairn/contract/host-record";
import { admissionClock } from "./admission-probe.ts";
import { runMcpCommand } from "./mcp-command.ts";
import { claudeRegistrationDrift } from "./corpus-registration-release.ts";
import { CorpusHomePolicyError, preflightCorpusHome } from "@cairn/contract/corpus-home-policy";
import { inspectAgentEnvironment } from "@cairn/agent-environment";
import { CONFIG_FILE_MODE } from "@cairn/contract/config-writer";
import { dockerAvailable } from "./model-gateway-install.ts";
import { readVerifiedKeptGateways } from "./kept-gateways.ts";
import { keptGatewayChoice } from "./kept-gateway-restore.ts";
import { emitHelperRun } from "./command-telemetry.ts";
import { runHostInstall } from "./install-host.ts";
import type { CheckedHostInstall } from "./install-shared-types.ts";
import { resolveHostInstallRequest, validateHostFlags } from "./host-install-config.ts";
import { resolveMemberContext, runMemberInstall } from "./install-member.ts";
import { planMemberHerdrTakeOver } from "./member-herdr-take-over.ts";
import { installWait } from "./install-progress.ts";
import { ensureSetupProbeDirectory } from "./setup-final-check.ts";
import { McpRegistrationFailed, SetupCancelled, publicSetupFailureReason } from "./setup-types.ts";
import { LEGACY_CORPUS_CHANGED, recheckLegacyCorpus } from "./corpus-older-install.ts";

import type { HostInstallRequest, InstallRequest, ParsedInstallRequest, InstallContext, InstallOutcome } from "./install-types.ts";
import { narrowedFoldersRecords, printNarrowedSince, recordNames } from "./narrowed-folders.ts";
export type { InstallRequest, ParsedInstallRequest, InstallContext, InstallOutcome } from "./install-types.ts";

export const HOST_INSTALL_CHECK_USAGE = "  cairn install --role host --check [--write-host-state <absolute path>]  Plan without writing or stopping services.";

/** Installs the selected role and observes its supervised application. */
export async function runInstall(parsed: ParsedInstallRequest, context: InstallContext): Promise<InstallOutcome> {
  if (parsed.role === "host" && parsed.check === true) return refused("Use the host install check entry point.");
  if (parsed.role === "member" && parsed.check === true) return refused("Use the install check entry point.");
  return runInstallOperation(parsed, context, "services");
}

export function runInstallCommand(parsed: ParsedInstallRequest, context: InstallContext): Promise<InstallOutcome | CheckedHostInstall> {
  if (parsed.role === "member" && parsed.check === true) return planMemberHerdrTakeOver(parsed, resolveMemberContext(context, parsed.launchDaemon));
  return runInstallOperation(parsed, context, parsed.role === "host" && parsed.check === true ? "check" : "services");
}

/** Writes the host install's configuration and pending service record without starting services. */
export async function prepareHostInstallConfig(request: HostInstallRequest, context: InstallContext): Promise<InstallOutcome> {
  return runInstallOperation(request, context, "configuration");
}

async function installPreflight(parsed: ParsedInstallRequest, context: InstallContext): Promise<InstallOutcome | undefined> {
  if (parsed.launchDaemon === true && context.platform !== "darwin") return { status: "refused", reason: "--launch-daemon requires macOS.", usage: true };
  if (parsed.role === "host" && context.host?.legacySetup !== undefined) {
    try { await recheckLegacyCorpus(context.environment, context.host.legacySetup.expected); }
    catch (error) { return refused(error instanceof Error ? error.message : LEGACY_CORPUS_CHANGED); }
  }
  try { await preflightCorpusHome(context.environment, context.platform); }
  catch (error) {
    if (error instanceof CorpusHomePolicyError) return { status: "refused", reason: error.message };
    throw error;
  }
  return undefined;
}

function runInstallOperation(parsed: ParsedInstallRequest, context: InstallContext, stage: "configuration" | "services"): Promise<InstallOutcome>;
function runInstallOperation(parsed: ParsedInstallRequest, context: InstallContext, stage: "configuration" | "services" | "check"): Promise<InstallOutcome | CheckedHostInstall>;
async function runInstallOperation(parsed: ParsedInstallRequest, context: InstallContext, stage: "configuration" | "services" | "check"): Promise<InstallOutcome | CheckedHostInstall> {
  const preflight = await installPreflight(parsed, context);
  if (preflight !== undefined) return preflight;
  const takeover = await prepareKeptInstall(parsed, context);
  if ("reason" in takeover) return takeover;
  return installOperation(takeover.request, takeover.context, stage);
}

async function prepareKeptInstall(parsed: ParsedInstallRequest, context: InstallContext): Promise<{ request: ParsedInstallRequest; context: InstallContext } | Extract<InstallOutcome, { status: "refused" }>> {
  const kept = await installWait(context, "checking kept gateways", context.host?.clock ?? context.member?.clock ?? admissionClock,
    () => readVerifiedKeptGateways(context.environment, context.platform, context.docker, true), result => typeof result !== "string");
  if (typeof kept === "string") return refused(kept);
  if (context.keptGatewayDigest !== undefined && context.keptGatewayDigest !== (kept?.digest ?? null)) return refused("Nothing changed. The kept gateway folder changed. Retry setup.");
  if (kept === undefined) return { request: parsed, context: { ...context, keptGatewayDigest: null } };
  const selected = parsed.role === "host" ? await resolveHostInstallRequest(parsed, context.environment, kept.resuming ? kept.digest : undefined) : { request: parsed };
  if ("refused" in selected) return refused(selected.refused);
  const request = selected.request;
  const local = request.role === "host" && request.local !== true
    && (request.modelGatewayMachine ?? (kept.resuming || request.relayHostname !== undefined ? request.nodeId : undefined)) === request.nodeId;
  const mismatch = keptGatewayChoice(kept, local, request.modelGatewayKinds ?? kept.manifest.kinds, context.keptGatewayDigest === undefined ? context.print : undefined);
  if (mismatch !== undefined) return { status: "refused", reason: mismatch };
  if (!local && kept.resuming && request.role === "host") return refused("Nothing changed. Select this host and the kept gateway kinds to resume takeover.");
  return { request: local && request.relayHostname !== undefined ? { ...request, modelGatewayMachine: request.nodeId, modelGateway: true, modelGatewayKinds: kept.manifest.kinds } : request,
    context: { ...context, keptGatewayDigest: kept.digest, ...(local ? { restoreKeptGateway: true } : {}) } };
}

async function installOperation(parsed: ParsedInstallRequest, context: InstallContext, stage: "configuration" | "services" | "check"): Promise<InstallOutcome | CheckedHostInstall> {
  const nodeRefusal = checkNodePin(context);
  if (nodeRefusal !== undefined) {
    return refused(nodeRefusal);
  }
  if (stage !== "check" && parsed.role === "host" && context.platform !== "darwin" && context.platform !== "win32") {
    validateHostFlags(parsed);
    const gateway = await prepareInstallGateway(parsed, context);
    return "refused" in gateway ? refused(gateway.refused) : runHostInstall(gateway.request, gateway.context, stage);
  }
  let request: InstallRequest;
  let retiring = false;
  if (parsed.role === "host") {
    const selected = await resolveHostInstallRequest(parsed, context.environment, context.keptGatewayDigest === null ? null : undefined);
    if ("refused" in selected) return refused(selected.refused);
    ({ request, retiring = false } = selected);
  } else request = parsed;
  if (request.role === "host") validateHostFlags(request);
  const gateway = await prepareInstallGateway(request, context, retiring);
  if ("refused" in gateway) return refused(gateway.refused);
  if (stage === "check" && gateway.request.role === "host") return runHostInstall(gateway.request, gateway.context, "check");
  const records = narrowedFoldersRecords(context.environment);
  const before = await recordNames(records);
  const finish = (outcome: InstallOutcome, lock: RunLock) => registerInstalledCorpus(gateway.request, gateway.context, outcome, lock);
  let configured = false;
  const outcome = gateway.request.role === "host" ? await runHostInstall(gateway.request, gateway.context, stage === "configuration" ? "configuration" : "services", finish)
    : await runMemberInstall(gateway.request, { ...gateway.context, onMemberConfigured: () => { configured = true; } }, finish);
  // A new member ends "not admitted" or fails a later step with its config in place, and the host admits it with no second install.
  if (configured || (stage === "services" && outcome.status === "written")) await installWait(gateway.context, "checking setup check folder", gateway.context.host?.clock ?? gateway.context.member?.clock ?? admissionClock,
    () => ensureSetupProbeDirectory(gateway.context, gateway.context.warn ?? gateway.context.print ?? (() => {})));
  await printNarrowedSince(records, before, context.print ?? (() => {}));
  return outcome;
}

async function prepareInstallGateway<Request extends ParsedInstallRequest>(request: Request, context: InstallContext, retiring = false): Promise<{ request: Request; context: InstallContext } | { refused: string }> {
  if (retiring) return { request, context };
  // The gateway machine runs the balancers, so naming this host as it needs Docker here too.
  if (request.role === "host" && request.modelGatewayMachine !== undefined && request.modelGatewayMachine === request.nodeId) request = { ...request, modelGateway: true };
  if (request.modelGateway === true && typeof context.keptGatewayDigest === "string" && context.restoreKeptGateway !== true) {
    return { refused: "Nothing changed. Take over the kept gateways before installing a gateway on this host." };
  }
  if (request.modelGateway === true && typeof context.keptGatewayDigest !== "string") {
    // The record is asked first: with Docker down the person would otherwise not learn which machine runs the gateways.
    const closed = await readGatewayMoveRefusal(context.environment, request.nodeId);
    if (closed !== undefined) return { refused: `${closed} Nothing was written.` };
    const adapter = context.docker;
    const probeStarted = process.hrtime.bigint();
    const available = await installWait(context, "checking docker", context.host?.clock ?? context.member?.clock ?? admissionClock, () => dockerAvailable(adapter), result => result === true);
    const telemetry = context.modelGatewayRuntime?.telemetry
      ?? ((started: bigint, exitCode: number) => emitHelperRun("model-gateway-install.ts", started, exitCode,
        context.environment));
    await emitHelperRun("model-gateway-install.ts", probeStarted, available ? 0 : 1, context.environment);
    if (!available) return { refused: adapter.unavailableReason ?? "Docker is missing or unreachable." };
    context = { ...context, modelGatewayRuntime: { ...context.modelGatewayRuntime, telemetry } };
  }
  return { request, context };
}

export function describeInstallOutcome(outcome: Extract<InstallOutcome, { status: "written" }>): string {
  const mode = CONFIG_FILE_MODE.toString(8).padStart(4, "0");
  return `wrote the ${outcome.role} config for node ${outcome.nodeId} to ${outcome.configPath} (mode ${mode}, owner only)`;
}

function checkNodePin(context: InstallContext): string | undefined {
  const { node } = inspectAgentEnvironment({
    environment: context.environment,
    repositoryRoot: context.repositoryRoot,
    runningNodeVersion: context.runningNodeVersion,
  });
  if (node.status === "matches") {
    return undefined;
  }
  if (node.status === "mismatch") {
    return `cairn install refuses to run under Node ${node.actual}; this repository pins Node ${node.expected} (.nvmrc). Nothing was written.`;
  }
  return `cairn install cannot confirm the Node version: ${node.reason}. Nothing was written.`;
}


function refused(reason: string): Extract<InstallOutcome, { status: "refused" }> { return { status: "refused", reason }; }

async function registerInstalledCorpus(request: InstallRequest, context: InstallContext, written: InstallOutcome, publicationLock: RunLock): Promise<InstallOutcome> {
  if (written.status !== "written") return written;
  let outcome = written;
  try {
    for (const agent of await context.repointAgentCorpus?.(outcome.nodeId) ?? []) context.print?.(`${agent} corpus registration named an earlier release; registered this release`);
  } catch (error) {
    context.warn?.(publicSetupFailureReason(error, error instanceof SetupCancelled ? error.message : "Corpus registration unconfirmed."));
    outcome = { ...outcome, claudeRegistrationFailed: true, ...(error instanceof McpRegistrationFailed ? { failedAgents: error.agents } : {}) };
  }
  // A saved registration follows the release like the config does, so a stale one is refreshed without the flag (CAI-3124).
  // A member registers the bundle, which the repoint above keeps current; an earlier build's mux record must not send it back through `cairn mcp install`.
  const drift = request.registerClaudeCorpus === true || outcome.role !== "host" ? undefined
    : await claudeRegistrationDrift(context.environment, outcome.nodeId, outcome.configPath, context.claudeCorpus?.read);
  if (request.registerClaudeCorpus !== true && drift === undefined) return outcome;
  if (drift !== undefined) context.print?.(`${drift}; registering this release`);
  const run = context.claudeCorpus?.run ?? ((argumentList: readonly string[]) => runMcpCommand(argumentList, {
    environment: context.environment, platform: context.platform, architecture: context.architecture ?? process.arch, publicationLock,
    print: context.print ?? (() => undefined), warn: context.warn ?? (() => undefined),
  }));
  const exit = await run(["install", ...(request.claudeExecutable === undefined ? [] : ["--claude-executable", request.claudeExecutable])]);
  if (exit === 0) return outcome;
  context.warn?.(`claude MCP cairn mcp install failed (exit ${exit}).`);
  return { ...outcome, claudeRegistrationFailed: true, failedAgents: [...new Set(["claude" as const, ...outcome.failedAgents ?? []])] };
}
