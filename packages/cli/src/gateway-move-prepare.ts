import { createWindowsConfigWriteOperations } from "@cairn/host-service";
import { loadConfig, withSystemHome } from "@cairn/contract/config";
import { GATEWAY_TRANSFER_PROGRESS, GATEWAY_TRANSFER_STOPPED, gatewayPrepareFactsSchema, gatewayPrepareRefusalDetailsSchema, gatewayStepRequestSchema, isGatewayTransfer, type GatewayStepRequest } from "@cairn/contract/host-move";
import { gatewayTransferRefusal } from "@cairn/host-service/move-pipe-client";
import { GATEWAY_PREPARE_COMMAND } from "@cairn/contract/protocol";
import { pendingGatewayRolePlan } from "@cairn/contract/gateway-move-state";
import { DEFAULT_GATEWAY_CLIENT_PORTS, resolveHostInstallPaths, resolveSetupAnswersPath } from "@cairn/contract/install-config";
import { gatewayClientPorts } from "./fleet-model-gateway.ts";
import { gatewayPortProblem } from "./gateway-client-preflight.ts";
import { createConfiguredGatewayDockerAdapter } from "./gateway-docker-endpoint.ts";
import { checkNewMachine } from "./gateway-move-check.ts";
import type { GatewayMoveSource } from "./gateway-move-source-types.ts";
import { readOldGateway } from "./gateway-move-source.ts";
import { planGatewayRoleChange } from "./gateway-role-files.ts";
import { readInstallRecord } from "./host-install-record.ts";
import type { GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { gatewayMoveOpen, gatewayName, CODEX_SIGN_IN_OWED, GATEWAY_LOGIN_COMMAND, type UpdatableGatewayKind } from "./model-gateway-record.ts";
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
  const pending = await pendingGatewayRolePlan(environment, config.daemon.nodeId).catch((error: unknown) => {
    if (error instanceof Error) throw new PrepareInputFailure(error.message, { cause: error });
    throw error;
  });
  if (pending !== undefined) return { refused: pending };
  const docker = adapter ?? await readPrepareInput("the Docker endpoint", () => createConfiguredGatewayDockerAdapter(platform, environment));
  const block = config.connector?.modelGateway;
  let trialImageLeft: string | undefined;
  const recover = async () => {
    const { readWithImageRecovery } = await import("./gateway-move-images.ts");
    await readWithImageRecovery({ environment,
      move: { role: "gateways", number: request.number, recordAt: request.recordAt, dockerHost: block?.mode === "gateway" ? block.dockerHost ?? null : null },
      ...(platform === "win32" ? { operations: createWindowsConfigWriteOperations() } : {}) }, docker, id => { trialImageLeft = id; }, true);
  };
  const options = { environment, platform, signal, adapter: docker, portProblem: gatewayPortProblem, recover };
  if (request.step === "prepare-destination") {
    if (block?.mode !== "client" || config.daemon.nodeId !== request.destination || request.sourceProbe === undefined) {
      return { refused: "This machine is not the destination gateway client." };
    }
    const source = { engineId: request.sourceProbe.engineId, containers: request.sourceProbe.containers
      .map(container => ({ ...container, plan: { name: container.name, volume: container.volume } })) };
    const { refusals, ...facts } = await readPrepareInput("destination Docker",
      () => checkNewMachine({ ...options, source, freedPorts: Object.values(gatewayClientPorts(block)) }));
    if (refusals.length > 0) return gatewayProbeRefusal(refusals, trialImageLeft);
    return publicFacts({ step: request.step, engineFreeBytes: facts.engineFreeBytes, driveFreeBytes: facts.driveFreeBytes, leftovers: facts.leftovers, ...(trialImageLeft === undefined ? {} : { trialImageLeft }) });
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
  if (trial.status === "refused") return gatewayRoleRefusal(trial.reason, trial.openUpdate);
  const source = await readPrepareInput("source Docker", () => readOldGateway({ ...options, gateway, stateDirectory: paths.cairnState,
    allowCustomImage: true, codexGatewayImage: config.connector?.codexGatewayImage, clientPorts: { ...DEFAULT_GATEWAY_CLIENT_PORTS, ...savedPorts } }));
  if (source.refusals.length > 0) return gatewayProbeRefusal(source.refusals, trialImageLeft);
  return sourcePrepareFacts(source, trialImageLeft);
}

const probeReasons = new Map([
  ["saved-move", "Gateway recovery state belongs to a different move or Docker endpoint. Go back to clean up."],
  ["check-busy", "Another command holds the gateway install lock. Wait for it to finish."],
  ["docker-unreachable", "Docker does not answer on this machine."],
  ["probe-failed", "Docker could not publish the destination port."],
  ["drive-unread", "Free space on the destination drive could not be read."],
  ["drive-full", "Free space on the destination drive before retrying."],
  ["engine-disk", "Free space in destination Docker before retrying."],
  ["old-engine-disk", "Free space in source Docker before retrying."],
  ["same-engine", "Both machines use the same Docker engine."],
  ["source-engine-missing", "The source Docker engine ID is missing."],
  ["port-taken", "Free the required destination ports before retrying."],
  ["client-port-taken", "Free the required source client ports before retrying."],
  ["port-unreachable", "The participant could not reach a published Docker port."],
  ["ports-unchecked", "Some ports were not checked."],
  ["container-taken", "A required container name is already in use on the destination."],
  ["volume-taken", "A required destination volume belongs to another owner."],
  ["image-unread", "The Docker helper image could not be inspected."],
  ["image-pull", "The Docker helper image could not be pulled."],
  ["image-unknown", "The source runs a gateway image that Cairn does not know."],
  ["custom-image", "The source runs a custom image that cannot move yet. Use an approved image before retrying."],
  ["setting-cannot-move", "A source container has settings that cannot move. Check the source container configuration."],
  ["nothing-set-up", "No gateway is set up on the source."],
  ["gateway-down", "Start the source gateways before retrying."],
  ["gemini-identity", "Check that the source Gemini container is the one Cairn installed."],
  ["update-unfinished", "Finish the gateway update before retrying."],
  ["setup-unfinished", "Finish gateway setup before retrying."],
  ["removal-unfinished", "Finish Gemini removal before retrying."],
  ["stopped", "The gateway check was stopped. A check helper may remain. Retry the check or run cairn role-move end."],
  ["cleanup-failed", "A check helper may remain. Retry the check or run cairn role-move end."],
]);
function publicProbeReason({ code, details }: Pick<GatewayMoveRefusal, "code" | "details">): string {
  const reason = probeReasons.get(code);
  if (reason === undefined) return "Docker could not finish the gateway check. Check Docker and retry. A check helper may remain.";
  const parsed = gatewayPrepareRefusalDetailsSchema.safeParse(details);
  if (!parsed.success) return reason;
  const { gateway, gateways, container, volume, ports, neededBytes, settings } = parsed.data;
  return [reason, gateway === undefined ? "" : `Gateway: ${gatewayName(gateway)}.`,
    gateways?.length ? `Gateways: ${gateways.map(gatewayName).join(", ")}.` : "",
    container === undefined ? "" : `Container: ${container}.`, volume === undefined ? "" : `Volume: ${volume}.`,
    ports?.length ? `Ports: ${ports.join(", ")}.` : "", neededBytes === undefined ? "" : `Needed: ${neededBytes} bytes.`,
    settings?.length ? `Settings: ${settings.join(", ")}.` : ""].filter(Boolean).join(" ");
}

export function gatewayProbeRefusal(refusals: readonly GatewayMoveRefusal[], trialImageLeft?: string) {
  const warning = trialImageLeft === undefined ? "" : `Could not remove trial image ${trialImageLeft}. `;
  return { refused: (warning + [...new Set(refusals.map(publicProbeReason))].join(" ")).slice(0, 1_000) };
}

const safeRoleRefusals = new Set([
  "Finish the pending gateway takeover before moving gateways.",
  `${CODEX_SIGN_IN_OWED} Run: ${GATEWAY_LOGIN_COMMAND}`,
  "Gemini's removal is not finished. Run cairn install on this machine first.",
  "TeamClaude's certificate is missing or not valid.",
  "Another gateway change is saved here; undo first.",
]);
export function gatewayRoleRefusal(reason: string, openUpdate?: UpdatableGatewayKind) {
  if (openUpdate !== undefined) return { refused: gatewayMoveOpen(openUpdate).message };
  return { refused: safeRoleRefusals.has(reason) ? reason
    : "The source role check refused. Check the local install record and finish gateway setup before retrying." };
}
export function sourcePrepareFacts(source: GatewayMoveSource, trialImageLeft?: string) {
  return publicFacts({ ...(trialImageLeft === undefined ? {} : { trialImageLeft }), step: "prepare-source", engineId: source.engineId, engineFreeBytes: source.engineFreeBytes,
    containers: source.containers.map(({ plan, kind, id, architecture, imageId, transfer, imageBytes, volumeBytes, createdByCairn, ports }) => ({
      kind, id, architecture, name: plan.name, volume: plan.volume, imageBytes, volumeBytes, createdByCairn, ports,
      ...("stream" in transfer ? { customImageId: imageId } : { digest: transfer.pull }),
    })) });
}
function publicFacts(value: unknown) {
  const parsed = gatewayPrepareFactsSchema.safeParse(value);
  return parsed.success ? parsed.data : { refused: `Invalid gateway prepare fact: ${parsed.error.issues[0]?.path.join(".") || "result"}.` };
}

export async function serveGatewayPrepare(incoming: Promise<unknown>, signal: AbortSignal, channel: Pick<NodeJS.Process, "send" | "connected" | "disconnect"> = process,
  runTransfer?: typeof import("./gateway-move-transfer-step.ts")["transferGatewayMachine"]): Promise<void> {
  if (channel.send === undefined) throw new Error(`${GATEWAY_PREPARE_COMMAND} requires a parent process.`);
  if (!channel.connected) return;
  const value = signal.aborted ? undefined : await Promise.race([incoming, new Promise<undefined>(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true }))]);
  if (signal.aborted) { if (channel.connected) channel.disconnect?.(); return; }
  const request = gatewayStepRequestSchema.safeParse(value);
  const environment = withSystemHome(process.env);
  const reply = !request.success ? { refused: "Invalid gateway prepare request." } : isGatewayTransfer(request.data.step)
    ? await transfer(request.data, environment, signal, () => {
      if (channel.connected) channel.send?.(GATEWAY_TRANSFER_PROGRESS, error => { if (error && channel.connected) channel.disconnect?.(); });
    }, runTransfer)
    : await prepareGatewayMachine(request.data, environment, process.platform, signal);
  if (channel.connected) channel.send(reply, () => { if (channel.connected) channel.disconnect?.(); });
}

async function transfer(request: GatewayStepRequest, environment: NodeJS.ProcessEnv, signal: AbortSignal, progress: () => void,
  runTransfer?: typeof import("./gateway-move-transfer-step.ts")["transferGatewayMachine"]) {
  try {
    if (runTransfer !== undefined) return await runTransfer(request, environment, signal, progress);
    const { transferGatewayMachine } = await import("./gateway-move-transfer-step.ts");
    return await transferGatewayMachine(request, environment, signal, progress);
  } catch (error) {
    // Transfer errors can quote private archive bytes or local paths.
    return signal.aborted && !(error instanceof Error && "code" in error && error.code === "GATEWAY_LEFTOVER") ? { refused: GATEWAY_TRANSFER_STOPPED } : gatewayTransferRefusal(error);
  }
}
