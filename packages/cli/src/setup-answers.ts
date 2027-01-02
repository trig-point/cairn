import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { configSchema, MODEL_BALANCER_IDS, resolveConfigFilePath, type CairnConfig, type ConfigEnvironment } from "@cairn/contract/config";
import { DEFAULT_GATEWAY_CLIENT_PORTS, hostInstallMode, resolveHostInstallPaths, resolveSetupAnswersPath } from "@cairn/contract/install-config";
import { writeConfigFileAtomically, nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { createWindowsConfigWriteOperations } from "@cairn/host-service";
import { requirePrivateFile } from "./corpus-files.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { retiredMemberValueSpans } from "./member-config-legacy.ts";
import { parseEffectiveMemberConfigText } from "./member-config-render.ts";
import { refuseUnadoptedConnector } from "./setup-adopt.ts";
import { parseSetupAnswers, requireSetup, type SetupAnswers } from "./setup-answer-schema.ts";
import { SetupInputError } from "./setup-input-error.ts";
import { gatewayClientPorts } from "./fleet-model-gateway.ts";
import { assertGatewayClientPorts } from "./gateway-client-preflight.ts";
import { SetupStepFailed } from "./setup-types.ts";
import { planWebhookRoute } from "./webhook-route-plan.ts";
import { admissionClock } from "./admission-probe.ts";
import { installWait } from "./install-progress.ts";
import { replaceableAnswers, type InstalledGateways } from "./setup-selection.ts";
import type { SetupContext, SetupStep } from "./setup-runner.ts";

const MAX_ANSWERS_BYTES = 16_384;
export async function readSetupDocument(path: string, platform: NodeJS.Platform): Promise<unknown> {
  await requirePrivateFile(path, "CORPUS_CONFIG_UNSAFE", platform);
  const before = await lstat(path, { bigint: true });
  requireSetup(before.size <= BigInt(MAX_ANSWERS_BYTES) && before.nlink === 1n, "Unsafe answers file.");
  const handle = await open(path, constants.O_RDONLY | (platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    const metadata = await handle.stat({ bigint: true });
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
export async function readSavedSetupAnswers(environment: ConfigEnvironment, platform: NodeJS.Platform, print?: (line: string) => void, onInvalid?: (error: unknown) => void): Promise<SetupAnswers | undefined> {
  try { return parseSetupAnswers(await readSetupDocument(resolveSetupAnswersPath(environment), platform), print); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (onInvalid === undefined) throw error;
    onInvalid(error);
    return undefined;
  }
}
/**
 * Unasked choices follow the installed gateways: all of them for the saved answers that Enter confirms,
 * and Gemini for an answers file that does not name it, since setup did not always ask about Gemini.
 */
export function followInstalledGateways(answers: SetupAnswers, installed: InstalledGateways | undefined, fromFile: boolean, print: (line: string) => void): SetupAnswers {
  if (answers.role !== "host" || answers.hostMode === "local" || installed === undefined) return answers;
  const named = answers.gatewayKinds;
  const kept = fromFile ? installed.kinds.filter((kind) => kind === "gemini" || named.includes(kind)) : installed.kinds;
  const gatewayKinds = fromFile ? [...new Set([...named, ...kept])] : kept;
  if (gatewayKinds.length === named.length && gatewayKinds.every((kind) => named.includes(kind))) return answers;
  const ownLogins = answers.destination.modelGatewayMachine === null;
  // Setup cannot remove a whole gateway, so a file that turns Claude and Codex off stops at the answers step.
  if (ownLogins && (installed.relayHostname === undefined || kept.length < installed.kinds.length)) return answers;
  print(fromFile ? "Gemini stays in the gateway." : `Installed gateways stay: ${gatewayKinds.join(", ")}.`);
  return parseSetupAnswers({ ...answers, gatewayKinds, ...(ownLogins ? { destination: { ...answers.destination, modelGatewayMachine: installed.machine },
    cloudflare: { ...answers.cloudflare, relayHostname: installed.relayHostname } } : {}) });
}
type InstalledAnswersOptions = Readonly<{ allowLocalUpgrade?: boolean }>;

function isLocalUpgrade(config: CairnConfig, answers: SetupAnswers, options?: InstalledAnswersOptions): boolean {
  return options?.allowLocalUpgrade === true && answers.role === "host" && answers.hostMode !== "local" && hostInstallMode(config) === "local"
    && config.tunnel.browserHostname === undefined && config.tunnel.uplinkHostname === undefined;
}

export function requireInstalledHostMode(config: CairnConfig, answers: SetupAnswers, options?: InstalledAnswersOptions): void {
  if (answers.role !== "host" || config.sidecar.fleet === undefined || hostInstallMode(config) === (answers.hostMode ?? "web-address")) return;
  if (isLocalUpgrade(config, answers, options)) {
    requireSetup(answers.gatewayKinds.length === 0 && answers.destination.modelGatewayMachine === null
      && answers.gatewayClientPorts === undefined && answers.cloudflare?.relayHostname === undefined,
      "Set up model gateways after adding the web address.");
    parseSetupAnswers(answers);
    return;
  }
  throw new SetupInputError(hostInstallMode(config) === "local"
    ? "Host mode cannot change after installation. Run cairn setup connect to add a web address."
    : "Host mode cannot change after installation.");
}
export async function installedAnswers(answers: SetupAnswers, environment: ConfigEnvironment, previous: SetupAnswers | undefined, options?: InstalledAnswersOptions): Promise<CairnConfig | undefined> {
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
  requireInstalledHostMode(config.data, answers, options);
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
    requireSetup(isLocalUpgrade(config.data, answers, options) || (
      config.data.tunnel.uplinkHostname === answers.cloudflare?.uplinkHostname && config.data.tunnel.browserHostname === answers.cloudflare?.browserHostname
    ), "Hostnames cannot change after installation.");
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
export function setupAnswersStep(answers: SetupAnswers, expected: SetupAnswers | undefined, preflight?: (line: string) => void, repair = false): SetupStep<SetupAnswers> {
  return {
    id: "setup-answers",
    applies: () => true,
    async check(context, signal) {
      try {
        let invalid: unknown;
        const current = await readSavedSetupAnswers(context.environment, context.platform, undefined, repair ? error => { invalid = error; } : undefined);
        if (invalid !== undefined && !await replaceableAnswersFile(context.environment, context.platform, invalid)) return { state: "conflicting", reason: cannotReplaceAnswers(context.environment) };
        if (!isDeepStrictEqual(current, expected) && !isDeepStrictEqual(current, answers)) return { state: "conflicting", reason: "Saved answers changed; rerun setup." };
        const config = await installedAnswers(answers, context.environment, current);
        if (preflight !== undefined) await preflightGatewayAnswers(context, config, signal, preflight);
        return isDeepStrictEqual(current, answers) ? { state: "done-and-ours" } : { state: "absent" };
      } catch (error) {
        if (error instanceof SetupStepFailed) return { state: "conflicting", reason: error.message };
        return error instanceof SetupInputError ? { state: "conflicting", reason: `${error.message} Answers: ${resolveSetupAnswersPath(context.environment)}` } : { state: "unknown", reason: `Cannot read saved answers: ${resolveSetupAnswersPath(context.environment)}` }; }
    },
    async action(context, _handoffs, signal) {
      let invalid: unknown;
      const current = await readSavedSetupAnswers(context.environment, context.platform, undefined, repair ? error => { invalid = error; } : undefined);
      requireSetup(isDeepStrictEqual(current, expected), "Saved answers changed; rerun setup.");
      requireSetup(invalid === undefined || await replaceableAnswersFile(context.environment, context.platform, invalid), cannotReplaceAnswers(context.environment));
      await installedAnswers(answers, context.environment, current);
      signal.throwIfAborted();
      const path = resolveSetupAnswersPath(context.environment);
      const windows = context.writeOperations === undefined && context.platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
      if (windows !== undefined) await windows.createPrivateDirectory(dirname(path));
      const operations = context.writeOperations ?? windows ?? nodeConfigWriteOperations;
      const saved = { ...answers, hostMode: answers.hostMode === "local" ? "local" : undefined };
      await writeConfigFileAtomically(path, `${JSON.stringify(saved, null, 2)}\n`, { replaceExisting: invalid !== undefined || current !== undefined, flushFolder: true }, operations);
    },
  };
}

export function cannotReplaceAnswers(environment: ConfigEnvironment): string {
  return `Cannot replace saved answers: ${resolveSetupAnswersPath(environment)}`;
}
export async function replaceableAnswersFile(environment: ConfigEnvironment, platform: NodeJS.Platform, readError: unknown): Promise<boolean> {
  // On Windows only a file that was read, and then found wrong, can be replaced.
  if (platform === "win32" && !(readError instanceof SetupInputError)) return false;
  return replaceableAnswers(await lstat(resolveSetupAnswersPath(environment)));
}
