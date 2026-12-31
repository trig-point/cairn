import { loadConfig, withSystemHome } from "@cairn/contract/config";
import { gatewayPrepareFactsSchema, gatewayStepRequestSchema, type GatewayStepRequest } from "@cairn/contract/host-move";
import { GATEWAY_PREPARE_COMMAND } from "@cairn/contract/protocol";
import { DEFAULT_GATEWAY_CLIENT_PORTS, resolveHostInstallPaths, resolveSetupAnswersPath } from "@cairn/contract/install-config";
import { gatewayClientPorts } from "./fleet-model-gateway.ts";
import { gatewayPortProblem } from "./gateway-client-preflight.ts";
import { createConfiguredGatewayDockerAdapter } from "./gateway-docker-endpoint.ts";
import { checkNewMachine } from "./gateway-move-check.ts";
import type { GatewayMoveSource } from "./gateway-move-source-types.ts";
import { readOldGateway } from "./gateway-move-source.ts";
import { planGatewayRoleChange } from "./gateway-role-files.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { teamClaudeCaPath } from "./model-gateway-install.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { readOptionalText } from "./optional-text.ts";
import { parseSetupAnswers } from "./setup-answer-schema.ts";

export async function prepareGatewayMachine(request: GatewayStepRequest, environment: NodeJS.ProcessEnv, platform: NodeJS.Platform,
  signal: AbortSignal, adapter?: ModelGatewayDockerAdapter) {
  try { return await checkMachine(request, environment, platform, signal, adapter); }
  catch (error) {
    if (!(error instanceof PrepareInputFailure)) throw error;
    return { refused: error.message };
  }
}

class PrepareInputFailure extends Error {}

async function readPrepareInput<Result>(label: string, read: () => Result | Promise<Result>): Promise<Result> {
  try { return await read(); }
  catch (error) { throw new PrepareInputFailure(`Could not check ${label} during gateway prepare.`, { cause: error }); }
}

async function checkMachine(request: GatewayStepRequest, environment: NodeJS.ProcessEnv, platform: NodeJS.Platform,
  signal: AbortSignal, adapter: ModelGatewayDockerAdapter | undefined) {
  const config = await readPrepareInput("the Cairn config", () => loadConfig({ environment }));
  const docker = adapter ?? await readPrepareInput("the Docker endpoint", () => createConfiguredGatewayDockerAdapter(platform, environment));
  const options = { environment, platform, signal, adapter: docker, portProblem: gatewayPortProblem };
  const block = config.connector?.modelGateway;
  if (request.step === "prepare-destination") {
    if (block?.mode !== "client" || config.daemon.nodeId !== request.destination || request.sourceProbe === undefined) {
      return { refused: "This machine is not the destination gateway client." };
    }
    const source = { engineId: request.sourceProbe.engineId, containers: request.sourceProbe.containers
      .map(container => ({ ...container, plan: { name: container.name, volume: container.volume } })) };
    const { refusals, ...facts } = await readPrepareInput("destination Docker",
      () => checkNewMachine({ ...options, source, freedPorts: Object.values(gatewayClientPorts(block)) }));
    if (refusals.length > 0) return { refused: refusals.map(({ message }) => message).join(" ").slice(0, 1_000) };
    return publicFacts({ step: request.step, engineFreeBytes: facts.engineFreeBytes, driveFreeBytes: facts.driveFreeBytes, leftovers: facts.leftovers });
  }
  if (request.step !== "prepare-source" || block?.mode !== "gateway" || config.daemon.nodeId !== request.old) {
    return { refused: "This machine is not the source gateway." };
  }
  const paths = resolveHostInstallPaths(withSystemHome(environment), config.daemon.nodeId);
  const problems: string[] = [];
  const { modelGateway: gateway } = await readPrepareInput("the gateway install record", () => readInstallRecord(paths.recordPath, problems));
  if (problems.length > 0 || gateway === undefined) return { refused: "The gateway install record could not be read." };
  const savedPorts = await readPrepareInput("the setup answers", async () => {
    const answers = await readOptionalText(resolveSetupAnswersPath(environment));
    return answers === undefined ? undefined : parseSetupAnswers(JSON.parse(answers)).gatewayClientPorts;
  });
  const claudeCa = await readPrepareInput("the TeamClaude CA", () => readOptionalText(teamClaudeCaPath(paths.cairnState)));
  const trial = await readPrepareInput("the source role change", () => planGatewayRoleChange({ environment, platform,
    move: { number: request.number, recordAt: request.recordAt, from: request.old, to: request.destination },
    ...(claudeCa === undefined ? {} : { claudeCa }) }));
  if (trial.status === "refused") return { refused: trial.reason.slice(0, 1_000) };
  const source = await readPrepareInput("source Docker", () => readOldGateway({ ...options, gateway, stateDirectory: paths.cairnState,
    codexGatewayImage: config.connector?.codexGatewayImage, clientPorts: { ...DEFAULT_GATEWAY_CLIENT_PORTS, ...savedPorts } }));
  if (source.refusals.length > 0) return { refused: source.refusals.map(({ message }) => message).join(" ").slice(0, 1_000) };
  return sourcePrepareFacts(source);
}

export function sourcePrepareFacts(source: GatewayMoveSource) {
  return publicFacts({ step: "prepare-source", engineId: source.engineId, engineFreeBytes: source.engineFreeBytes,
    containers: source.containers.map(({ plan, kind, id, architecture, imageId, transfer, imageBytes, volumeBytes, createdByCairn, ports }) => ({
      kind, id, architecture, name: plan.name, volume: plan.volume, imageBytes, volumeBytes, createdByCairn, ports,
      ...("stream" in transfer ? { customImageId: imageId } : { digest: transfer.pull }),
    })) });
}

function publicFacts(value: unknown) {
  const parsed = gatewayPrepareFactsSchema.safeParse(value);
  return parsed.success ? parsed.data : { refused: `Invalid gateway prepare fact: ${parsed.error.issues[0]?.path.join(".") || "result"}.` };
}

export async function serveGatewayPrepare(incoming: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (process.send === undefined) throw new Error(`${GATEWAY_PREPARE_COMMAND} requires a parent process.`);
  if (!process.connected) return;
  const value = await Promise.race([incoming, new Promise<undefined>(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true }))]);
  if (signal.aborted) { if (process.connected) process.disconnect?.(); return; }
  const request = gatewayStepRequestSchema.safeParse(value);
  const reply = request.success ? await prepareGatewayMachine(request.data, withSystemHome(process.env), process.platform, signal)
    : { refused: "Invalid gateway prepare request." };
  if (process.connected) process.send(reply, () => { if (process.connected) process.disconnect?.(); });
}
