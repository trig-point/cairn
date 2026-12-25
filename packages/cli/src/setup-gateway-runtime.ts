import { configSchema } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { parseMachineCredential } from "@cairn/contract/fleet";
import { probeRelayStream, readClientKey, systemKeyVerdictProbes } from "@cairn/connector";
import { readProtectedText } from "./admission-files.ts";
import { admissionClock } from "./admission-probe.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { observeGatewayFeed } from "./host-install-readiness.ts";
import { configuredCodexGatewayImage, configuredLocalGateway } from "./gateway-docker-endpoint.ts";
import { inspectGatewayBalancer } from "./model-gateway-install.ts";
import { checkLocalSetupGateway, checkMemberSetupGateway } from "./setup-gateway.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import type { GatewayKeyReading } from "./model-gateway-dashboard.ts";
import { gatewayName } from "./model-gateway-record.ts";
import type { HostInstallRequest } from "./install-types.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupCheck, SetupContext } from "./setup-runner.ts";
import { publicSetupFailureReason } from "./setup-types.ts";

const KEY_PROBE_MILLISECONDS = 5_000;

/** Only the CLI entry and the smokes pass the real Docker adapter; tests pass a fake (CAI-3172). */
export type SetupDockerContext = SetupContext<SetupAnswers> & Readonly<{ docker: ModelGatewayDockerAdapter }>;

export function setupGatewayTools(context: SetupDockerContext, signal: AbortSignal): Readonly<{ adapter: ModelGatewayDockerAdapter; signal: AbortSignal }> {
  const adapter = context.docker;
  return {
    signal,
    adapter: { ...adapter, get unavailableReason() { return adapter.unavailableReason; }, get commandPrefix() { return adapter.commandPrefix ?? "docker"; }, run: async (args, mode, inner) => {
      signal.throwIfAborted();
      const result = await adapter.run(args, mode, inner === undefined ? signal : AbortSignal.any([signal, inner]));
      signal.throwIfAborted();
      return result;
    }, runCleanup: (args, mode, inner) => (adapter.runCleanup ?? adapter.run)(args, mode, inner), ...(adapter.runWithInput === undefined ? {} : { runWithInput: (args, input, inner, output) => adapter.runWithInput!(args, input, inner === undefined ? signal : AbortSignal.any([signal, inner]), output) }) },
  };
}

/** Whether every selected gateway accepts this host's client key, which the host's service makes about once a minute. */
export async function checkHostGatewayKey(context: SetupContext<SetupAnswers>, signal: AbortSignal, probes = systemKeyVerdictProbes): Promise<GatewayKeyReading> {
  const gateway = configuredLocalGateway(context.environment);
  if (gateway === undefined || context.answers.gatewayKinds.some((kind) => gateway[kind] === undefined)) {
    return { accepted: false, final: true, reason: "The Cairn config does not name every gateway here." };
  }
  // The connector checks who can read the file. Asking Windows here would start PowerShell at every look.
  const read = () => readClientKey(gateway.clientKeyPath, context.platform);
  let reading = read();
  // A file that is replaced during the read looks unusable once.
  if (reading.kind !== "read" && reading.reason === "gateway-key-unsafe") reading = read();
  if (reading.kind !== "read") {
    return reading.reason === "gateway-key-missing" ? { accepted: false, reason: "The gateways have no key yet." }
      : { accepted: false, final: true, reason: `Cannot use the gateway key file ${gateway.clientKeyPath}. Delete it.` };
  }
  for (const kind of context.answers.gatewayKinds) {
    signal.throwIfAborted();
    const verdict = await probes[kind](gateway[kind]!.port, reading.key, KEY_PROBE_MILLISECONDS);
    if (verdict !== "accepted") {
      return { accepted: false, reason: `${gatewayName(kind)} ${verdict === "rejected" ? "does not accept its key yet" : "did not answer the key check"}.` };
    }
  }
  return { accepted: true };
}

/** A step gets either its runtime or the Docker adapter the default runtime needs. */
export type SetupRuntimeChoice<Runtime> = Readonly<{ runtime: (context: SetupContext<SetupAnswers>) => Runtime; docker?: undefined }>
  | Readonly<{ docker: ModelGatewayDockerAdapter; runtime?: undefined }>;

export async function checkSetupGateway(context: SetupDockerContext, request: HostInstallRequest, signal: AbortSignal): Promise<SetupCheck> {
  try {
    signal.throwIfAborted();
    const paths = resolveHostInstallPaths(context.environment, request.nodeId);
    const problems: string[] = [];
    const record = await readInstallRecord(paths.recordPath, problems);
    if (problems.length > 0) return { state: "unknown", reason: "Cannot read the gateway install record." };
    const nodeId = context.answers.destination.modelGatewayMachine;
    if (nodeId === null) return { state: "conflicting", reason: "No gateway was selected." };
    // A member's answers name no kinds; its gateway record does.
    const balancers = context.answers.gatewayKinds.length > 0 ? context.answers.gatewayKinds : record.modelGateway?.balancers ?? [];
    const selection = { nodeId, balancers };
    const codexGatewayImage = configuredCodexGatewayImage(context.environment);
    if (nodeId === request.nodeId) return await checkLocalSetupGateway({ selection, record: record.modelGateway,
      installedHost: { state: "done-and-ours" }, signal,
      inspect: (_gateway, balancer) => inspectGatewayBalancer({ ...setupGatewayTools(context, signal), codexGatewayImage, stateDirectory: paths.cairnState, record, balancer, signal, ...(context.answers.role === "host" ? { withoutAccounts: true as const } : {}) }),
    });
    const text = await readProtectedText(paths.configPath, { platform: context.platform });
    if (text === undefined) return { state: "unknown", reason: "Cannot read the host configuration." };
    const config = configSchema.parse(JSON.parse(text));
    const relayUrl = config.tunnel.relayHostname === undefined ? undefined : `wss://${config.tunnel.relayHostname}`;
    if (record.fleetModelGateway !== "gateway" || config.modelRelay === undefined || relayUrl === undefined) return { state: "unknown", reason: "Cannot read the fleet gateway choice." };
    const feed = await observeGatewayFeed(config, nodeId, signal);
    const credentialText = await readProtectedText(paths.credentialPath, { platform: context.platform });
    if (credentialText === undefined) return { state: "unknown", reason: "Cannot read the host credential." };
    const credential = parseMachineCredential(JSON.parse(credentialText));
    if (credential.nodeId !== request.nodeId) return { state: "conflicting", reason: "The credential belongs to another machine." };
    return await checkMemberSetupGateway({ selection, relayUrl: `wss://${context.answers.cloudflare!.relayHostname!}`,
      fleet: { mode: "gateway", gatewayNodeId: config.modelRelay.gatewayNodeId, relayUrl, balancers: config.modelRelay.balancers }, feed, signal,
      probe: async (balancer) => {
        const reach = await probeRelayStream({ relayUrl, secret: credential.secret, balancer, signal, waitMs: 5_000,
          clock: { now: () => admissionClock.now(), setTimeout: (callback: () => void, delay: number) => admissionClock.schedule(callback, delay), clearTimeout: (cancel) => { (cancel as () => void)(); } } });
        signal.throwIfAborted();
        if (!reach.reachable && reach.hop === "relay" && (reach.detail.endsWith(" (401)") || reach.detail.endsWith(" (403)"))) {
          return { state: "unknown", reason: "The relay refused this host's credential." };
        }
        return { state: reach.reachable ? "done-and-ours" : "absent" };
      },
    });
  } catch (error) { signal.throwIfAborted(); return { state: "unknown", reason: publicSetupFailureReason(error, "Cannot check gateway readiness.") }; }
}
