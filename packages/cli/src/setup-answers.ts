import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { configSchema, DEFAULT_MODEL_BALANCER_IDS, MODEL_BALANCER_IDS, resolveConfigFilePath, type CairnConfig, type ConfigEnvironment } from "@cairn/contract/config";
import { DEFAULT_GATEWAY_CLIENT_PORTS, resolveHostInstallPaths, resolveSetupAnswersPath } from "@cairn/contract/install-config";
import { writeConfigFileAtomically, nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { createWindowsConfigWriteOperations } from "@cairn/host-service";
import { requirePrivateFile } from "./corpus-files.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { retiredMemberValueSpans } from "./member-config-legacy.ts";
import { parseEffectiveMemberConfigText } from "./member-config-render.ts";
import { refuseUnadoptedConnector } from "./setup-adopt.ts";
import { parseSetupAnswers, requireSetup, SetupInputError, type SetupAnswers } from "./setup-answer-schema.ts";
import { gatewayClientPorts } from "./fleet-model-gateway.ts";
import { assertGatewayClientPorts } from "./gateway-client-preflight.ts";
import { SetupStepFailed } from "./setup-types.ts";
import { planWebhookRoute } from "./webhook-route-plan.ts";
import { admissionClock } from "./admission-probe.ts";
import { installWait } from "./install-progress.ts";
import type { SetupContext, SetupStep } from "./setup-runner.ts";

const MAX_ANSWERS_BYTES = 16_384;
export async function readSetupDocument(path: string, platform: NodeJS.Platform): Promise<unknown> {
  await requirePrivateFile(path, "CORPUS_CONFIG_UNSAFE", platform);
  const before = await lstat(path);
  requireSetup(before.size <= MAX_ANSWERS_BYTES && before.nlink === 1, "Unsafe answers file.");
  const handle = await open(path, constants.O_RDONLY | (platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    const metadata = await handle.stat();
    requireSetup(metadata.isFile() && metadata.dev === before.dev && metadata.ino === before.ino, "Answers file changed.");
    const bytes = Buffer.alloc(MAX_ANSWERS_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const reading = await handle.read(bytes, length, bytes.length - length, length);
      if (reading.bytesRead === 0) break;
      length += reading.bytesRead;
    }
    requireSetup(length > 0 && length <= MAX_ANSWERS_BYTES, "Invalid answers size.");
    try { return JSON.parse(bytes.subarray(0, length).toString("utf8")) as unknown; }
    catch { throw new SetupInputError("Invalid answers JSON."); }
  } finally { await handle.close(); }
}
export async function readSavedSetupAnswers(environment: ConfigEnvironment, platform: NodeJS.Platform, print?: (line: string) => void): Promise<SetupAnswers | undefined> {
  try { return parseSetupAnswers(await readSetupDocument(resolveSetupAnswersPath(environment), platform), print); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
type InstalledGateway = Readonly<{ machine: string; relayHostname: string }>;
/** Asks where the installed gateway is, for answers that chose none. */
export type AskInstalledGateway = (answers: SetupAnswers, installed: InstalledGateway) => Promise<SetupAnswers>;
function readInstalledRelayConfig(environment: ConfigEnvironment): Promise<CairnConfig | Readonly<{ unreadable: unknown }>> {
  return readFile(resolveConfigFilePath(environment), "utf8").then((text) => configSchema.parse(JSON.parse(text)))
    .catch((error: unknown) => ({ unreadable: error }));
}
/** An unreadable config reads as none; the answers step reports it. */
export async function hasInstalledGateway(environment: ConfigEnvironment): Promise<boolean> {
  const config = await readInstalledRelayConfig(environment);
  return !("unreadable" in config) && config.modelRelay !== undefined;
}
/**
 * Setup never asks about Gemini, so the installed host config decides it; an answers file may also add it.
 * An unreadable config changes nothing here, and the answers step reports it.
 */
export async function followInstalledGemini(answers: SetupAnswers, environment: ConfigEnvironment, fromFile: boolean, ask: AskInstalledGateway): Promise<SetupAnswers> {
  if (answers.role !== "host") return answers;
  const config = await readInstalledRelayConfig(environment);
  if ("unreadable" in config || config.modelRelay === undefined) return answers;
  const installed = config.modelRelay.balancers ?? DEFAULT_MODEL_BALANCER_IDS;
  if (answers.destination.modelGatewayMachine === null) {
    const relayHostname = config.tunnel.relayHostname;
    // Other installed kinds were answered no, and setup removes nothing by itself.
    if (installed.length !== 1 || installed[0] !== "gemini" || relayHostname === undefined) return answers;
    const gateway = { machine: config.modelRelay.gatewayNodeId, relayHostname };
    if (!fromFile) return ask(answers, gateway);
    return parseSetupAnswers({ ...answers, gatewayKinds: ["gemini"], destination: { ...answers.destination, modelGatewayMachine: gateway.machine },
      cloudflare: { ...answers.cloudflare, relayHostname } });
  }
  const named = answers.gatewayKinds.includes("gemini");
  const wanted = installed.includes("gemini") || fromFile && named;
  if (wanted === named) return answers;
  const others = answers.gatewayKinds.filter((kind) => kind !== "gemini");
  if (wanted) return { ...answers, gatewayKinds: [...others, "gemini"] };
  // A gateway needs a kind, so answers that named only Gemini take the installed ones.
  return { ...answers, gatewayKinds: others.length > 0 ? others : [...installed] };
}
async function installedAnswers(answers: SetupAnswers, environment: ConfigEnvironment, previous: SetupAnswers | undefined): Promise<CairnConfig | undefined> {
  let raw: unknown;
  let text: string;
  const configPath = resolveConfigFilePath(environment);
  try { text = await readFile(configPath, "utf8"); raw = JSON.parse(text); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw new SetupInputError("Cannot read installed config."); }
  await refuseUnadoptedConnector(text, environment, previous !== undefined);
  const problems: string[] = [];
  const member = answers.role === "member"
    ? (await readInstallRecord(resolveHostInstallPaths(environment, answers.nodeId).recordPath, problems)).member : undefined;
  const config = configSchema.safeParse(member?.retainedAdmission === undefined ? raw : parseAdoptedConfig(text, configPath));
  requireSetup(config.success, "Cannot validate installed config.");
  requireSetup(config.data.daemon.nodeId === answers.nodeId, "Node ID cannot change after installation.");
  requireSetup((config.data.sidecar.fleet !== undefined) === (answers.role === "host"), "Machine role cannot change after installation.");
  if (answers.corpus !== undefined) {
    for (const key of ["authoringRoot", "databasePath"] as const) {
      requireSetup(config.data.corpus[key] === undefined || config.data.corpus[key] === answers.corpus[key], "Corpus paths cannot change after installation.");
    }
  }
  if (previous !== undefined) {
    requireSetup(previous.destination.hostNodeId === answers.destination.hostNodeId, "Host destination cannot change after installation.");
    requireSetup(previous.destination.reviewResearchHost === answers.destination.reviewResearchHost, "Review host cannot change after installation.");
    if (answers.role === "member") requireSetup(previous.destination.corpusRepository === answers.destination.corpusRepository, "Corpus repository cannot change after installation.");
  }
  if (answers.role === "member") {
    requireSetup(config.data.connector?.uplink.url === answers.destination.uplinkUrl, "Host destination cannot change after installation.");
    const scheduled = config.data.connector?.scheduledReviewRepository;
    requireSetup(answers.scheduledReviewRepository === undefined || scheduled === undefined || scheduled.toLowerCase() === answers.scheduledReviewRepository.toLowerCase(),
      "Scheduled review repository cannot change after installation.");
    requireSetup(problems.length === 0, "Cannot validate installed member record.");
    if (member !== undefined) {
      requireSetup(member.nodeId === answers.nodeId && member.uplinkUrl === answers.destination.uplinkUrl, "Host destination cannot change after installation.");
      requireSetup(member.reviewResearchHostNodeId === answers.destination.reviewResearchHost, "Review host cannot change after installation.");
    }
  } else {
    requireSetup(config.data.fleet.reviewResearchHostNodeId === answers.destination.reviewResearchHost, "Review host cannot change after installation.");
    requireSetup(config.data.tunnel.uplinkHostname === answers.cloudflare?.uplinkHostname && config.data.tunnel.browserHostname === answers.cloudflare?.browserHostname, "Hostnames cannot change after installation.");
    if (config.data.tunnel.relayHostname !== undefined) requireSetup(config.data.tunnel.relayHostname === answers.cloudflare?.relayHostname, "Relay hostname cannot change after installation.");
    requireWebhookRoute(config.data.tunnel.webhookHostname, answers);
  }
  await installedPublisherAnswers(answers, environment);
  return config.data;
}

function requireWebhookRoute(installed: string | undefined, answers: SetupAnswers): void {
  const route = planWebhookRoute({ installed, requested: answers.cloudflare?.webhookHostname });
  if ("refused" in route) throw new SetupInputError(route.refused);
}

async function preflightGatewayAnswers(context: SetupContext<SetupAnswers>, config: CairnConfig | undefined, signal: AbortSignal, print: (line: string) => void): Promise<void> {
  const { answers } = context;
  const gateway = answers.destination.modelGatewayMachine;
  if (gateway === null || gateway === answers.nodeId) return;
  const saved = gatewayClientPorts(config?.connector?.modelGateway);
  const selected = { ...DEFAULT_GATEWAY_CLIENT_PORTS, ...saved, ...answers.gatewayClientPorts };
  const kinds = answers.role === "host" ? answers.gatewayKinds
    : MODEL_BALANCER_IDS.filter(kind => saved[kind] !== undefined || answers.gatewayClientPorts?.[kind] !== undefined);
  const planned = kinds.map(kind => [kind, selected[kind]] as const);
  requireSetup(new Set(planned.map(([, port]) => port)).size === planned.length, "Gateway client ports must differ.");
  const savedValues = Object.values(saved);
  const newPorts = planned.filter(([, port]) => !savedValues.includes(port));
  if (newPorts.length === 0) return;
  await installWait({ elapsed: true, progress: { isTerminal: false, write: line => print(line.trimEnd()) } }, "checking gateway client ports", admissionClock,
    () => assertGatewayClientPorts({ ports: Object.fromEntries(newPorts), signal, owned: () => Promise.resolve([]) }));
}

function parseAdoptedConfig(text: string, path: string): unknown {
  requireSetup(retiredMemberValueSpans(text).length <= 1, "Cannot validate installed config.");
  try { return JSON.parse(parseEffectiveMemberConfigText(text, path)) as unknown; }
  catch { throw new SetupInputError("Cannot validate installed config."); }
}
async function installedPublisherAnswers(answers: SetupAnswers, environment: ConfigEnvironment): Promise<void> {
  let publisher: unknown;
  try { publisher = JSON.parse(await readFile(resolveHostInstallPaths(environment, answers.nodeId).publisherConfigPath, "utf8")); }
  catch (error) { if (answers.role === "member" && (error as NodeJS.ErrnoException).code === "ENOENT") return; throw new SetupInputError("Cannot read installed corpus repository."); }
  requirePublisherAnswers(publisher, answers);
}
function requirePublisherAnswers(publisher: unknown, answers: SetupAnswers): void {
  requireSetup(publisher !== null && typeof publisher === "object", "Cannot read installed corpus config.");
  if (answers.role === "member" && answers.destination.corpusRepository !== undefined) requireSetup("remoteUrl" in publisher && publisher.remoteUrl === answers.destination.corpusRepository, "Corpus repository cannot change after installation.");
  if (answers.corpus === undefined) return;
  const canonical = "canonical" in publisher ? publisher.canonical : undefined;
  requireSetup(canonical !== null && typeof canonical === "object" && "authoringRoot" in canonical
    && canonical.authoringRoot === answers.corpus.authoringRoot, "Corpus paths disagree with the installed publisher.");
}
export function setupAnswersStep(answers: SetupAnswers, expected: SetupAnswers | undefined, preflight?: (line: string) => void): SetupStep<SetupAnswers> {
  return {
    id: "setup-answers",
    applies: () => true,
    async check(context, signal) {
      try {
        const current = await readSavedSetupAnswers(context.environment, context.platform);
        if (!isDeepStrictEqual(current, expected) && !isDeepStrictEqual(current, answers)) return { state: "conflicting", reason: "Saved answers changed; rerun setup." };
        const config = await installedAnswers(answers, context.environment, current);
        if (preflight !== undefined) await preflightGatewayAnswers(context, config, signal, preflight);
        return isDeepStrictEqual(current, answers) ? { state: "done-and-ours" } : { state: "absent" };
      } catch (error) {
        if (error instanceof SetupStepFailed) return { state: "conflicting", reason: error.message };
        return error instanceof SetupInputError ? { state: "conflicting", reason: `${error.message} Answers: ${resolveSetupAnswersPath(context.environment)}` } : { state: "unknown", reason: "Cannot read saved answers." }; }
    },
    async action(context, _handoffs, signal) {
      const current = await readSavedSetupAnswers(context.environment, context.platform);
      requireSetup(isDeepStrictEqual(current, expected), "Saved answers changed; rerun setup.");
      await installedAnswers(answers, context.environment, current);
      signal.throwIfAborted();
      const path = resolveSetupAnswersPath(context.environment);
      const windows = context.writeOperations === undefined && context.platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
      if (windows !== undefined) await windows.createPrivateDirectory(dirname(path));
      const operations = context.writeOperations ?? windows ?? nodeConfigWriteOperations;
      await writeConfigFileAtomically(path, `${JSON.stringify(answers, null, 2)}\n`, { replaceExisting: current !== undefined }, operations);
    },
  };
}
