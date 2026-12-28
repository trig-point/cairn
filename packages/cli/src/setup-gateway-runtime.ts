import { configSchema, MODEL_BALANCER_IDS, resolveFleetStatePath, type ModelBalancerId } from "@cairn/contract/config";
import { readGatewayMoveRefusal } from "@cairn/contract/host-record";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { parseMachineCredential } from "@cairn/contract/fleet";
import { probeRelayStream, readClientKey, systemKeyVerdictProbes } from "@cairn/connector";
import { readProtectedText } from "./admission-files.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { observeGatewayFeed } from "./host-install-readiness.ts";
import { configuredCodexGatewayImage, configuredLocalGateway } from "./gateway-docker-endpoint.ts";
import { inspectGatewayBalancer } from "./model-gateway-install.ts";
import { checkLocalSetupGateway, checkMemberSetupGateway } from "./setup-gateway.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { waitForGatewayKey, type GatewayKeyReading } from "./model-gateway-dashboard.ts";
import { gatewayName } from "./model-gateway-record.ts";
import type { HostInstallRequest } from "./install-types.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import { installWait } from "./install-progress.ts";
import type { SetupCheck, SetupContext, SetupStep } from "./setup-runner.ts";
import { publicSetupFailureReason, SetupStepFailed } from "./setup-types.ts";
import { hasLocalGateway } from "./setup-restart-ceiling.ts";
import { memberGatewayKeyAccepted } from "./setup-member-gateway-key.ts";

const KEY_PROBE_MILLISECONDS = 5_000;

/** Only the CLI entry and the smokes pass the real Docker adapter; tests pass a fake (CAI-3172). */
export type SetupDockerContext = SetupContext<SetupAnswers> & Readonly<{ docker: ModelGatewayDockerAdapter }>;

/** This machine's own gateway, on the host or on a member. */
export type LocalSetupGateway = Readonly<{
  check(signal: AbortSignal): Promise<SetupCheck>;
  /** Runs `install` when the gateway is not ready, then waits for the key that the host's service makes. */
  finish(install: () => Promise<void>, signal: AbortSignal): Promise<void>;
}>;

export function localSetupGateway({ command, wait, clock, read, readKey }: Readonly<{
  command: string; wait: Parameters<typeof installWait>[0]; clock: AdmissionClock;
  read: (signal: AbortSignal) => Promise<SetupCheck>; readKey: (signal: AbortSignal) => Promise<GatewayKeyReading>;
}>): LocalSetupGateway {
  const keyFailure = (reading: Exclude<GatewayKeyReading, { accepted: true }>) => `${reading.reason} Rerun ${command}${reading.final === true ? "" : " in a few minutes"}.`;
  return {
    check: async (signal) => {
      const reading = await read(signal);
      if (reading.state !== "done-and-ours") return reading;
      const key = await readKey(signal);
      if (key.accepted) return reading;
      return key.final === true ? { state: "unknown", reason: keyFailure(key) } : { state: "absent" };
    },
    finish: async (install, signal) => {
      for (let installed = false; ; installed = true) {
        const reading = await read(signal);
        if (reading.state === "done-and-ours") break;
        if ("reason" in reading) throw new SetupStepFailed(reading.reason);
        if (installed) throw new SetupStepFailed(`A gateway is not ready. Restart its container, then rerun ${command}.`);
        await install();
      }
      const key = await installWait({ ...wait, signal }, "waiting for the gateway key", clock, () => waitForGatewayKey(clock, signal, readKey), (reading) => reading.accepted);
      if (!key.accepted) throw new SetupStepFailed(keyFailure(key));
    },
  };
}

/** Asked before a readiness step's Docker check, so a machine the record closes is told that and not about Docker. */
export function recordFirst(step: SetupStep<SetupAnswers>): SetupStep<SetupAnswers> {
  return { ...step, check: async (context, signal) => {
    const closed = hasLocalGateway(context) ? await readGatewayMoveRefusal(context.environment, context.answers.nodeId) : undefined;
    return closed === undefined ? step.check(context, signal) : { state: "unknown", reason: closed };
  } };
}

/** The check after a step sees files, services and containers, so it would pass a gateway install that refused. */
export function createGatewayRefusals() {
  const failures = new WeakMap<SetupContext<SetupAnswers>, Error>();
  return {
    requireNone: (context: SetupContext<SetupAnswers>): void => {
      const failure = failures.get(context);
      if (failure !== undefined) throw failure;
    },
    keep: (context: SetupContext<SetupAnswers>, error: unknown, message: string): Error => {
      const failure = error instanceof Error ? error : new Error(message, { cause: error });
      if (hasLocalGateway(context)) failures.set(context, failure);
      return failure;
    },
  };
}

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

/** A member's answers name no kinds, so its config says which gateways it has. */
export function selectedGatewayKinds({ answers, environment }: Pick<SetupContext<SetupAnswers>, "answers" | "environment">): readonly ModelBalancerId[] {
  return answers.gatewayKinds.length > 0 ? answers.gatewayKinds : configuredGatewayKinds(environment);
}

function configuredGatewayKinds(environment: SetupContext<SetupAnswers>["environment"]): readonly ModelBalancerId[] {
  const gateway = configuredLocalGateway(environment);
  return MODEL_BALANCER_IDS.filter((kind) => gateway?.[kind] !== undefined);
}

/** Whether every gateway on this machine accepts its client key, which the host's service makes about once a minute. */
export async function checkLocalGatewayKey(context: SetupContext<SetupAnswers>, signal: AbortSignal, probes = systemKeyVerdictProbes): Promise<GatewayKeyReading> {
  const gateway = configuredLocalGateway(context.environment), kinds = selectedGatewayKinds(context);
  if (gateway === undefined || kinds.length === 0 || kinds.some((kind) => gateway[kind] === undefined)) {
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
  for (const kind of kinds) {
    signal.throwIfAborted();
    const verdict = await probes[kind](gateway[kind]!.port, reading.key, KEY_PROBE_MILLISECONDS);
    if (verdict !== "accepted") {
      return { accepted: false, reason: `${gatewayName(kind)} ${verdict === "rejected" ? "does not accept its key yet" : "could not check its key"}.` };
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
    const balancers = selectedGatewayKinds(context);
    // The member's install has not made it the gateway machine yet.
    if (balancers.length === 0 && context.answers.role === "member") return { state: "absent" };
    const selection = { nodeId, balancers };
    const codexGatewayImage = configuredCodexGatewayImage(context.environment);
    if (nodeId === request.nodeId) return await checkLocalSetupGateway({ selection, record: record.modelGateway,
      installedHost: { state: "done-and-ours" }, configured: configuredGatewayKinds(context.environment), signal,
      inspect: (_gateway, balancer) => inspectGatewayBalancer({ ...setupGatewayTools(context, signal), codexGatewayImage, stateDirectory: paths.cairnState, record, balancer, signal }),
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
    const reading = await checkMemberSetupGateway({ selection, relayUrl: `wss://${context.answers.cloudflare!.relayHostname!}`,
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
    if (reading.state !== "done-and-ours") return reading;
    const statePath = resolveFleetStatePath(config.sidecar.fleet?.statePath, context.environment);
    return { state: await memberGatewayKeyAccepted(statePath, nodeId, balancers, context.platform) ? "done-and-ours" : "absent" };
  } catch (error) { signal.throwIfAborted(); return { state: "unknown", reason: publicSetupFailureReason(error, "Cannot check gateway readiness.") }; }
}
