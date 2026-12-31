import { readFile, lstat, readdir, unlink } from "node:fs/promises";
import { dirname, basename, isAbsolute } from "node:path";
import { configSchema, DEFAULT_MODEL_BALANCER_IDS, isOperatorEmail, MODEL_BALANCER_IDS, RETIRED_AGENT_CREDENTIALS_KEY, type CairnConfigInput } from "@cairn/contract/config";
import { readConfigFileSnapshot, serializeConfig, type ConfigFileSnapshot, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { buildHostInstallConfig, DEFAULT_INSTALL_TUNNEL_NAME, DEFAULT_INSTALL_WEBHOOK_PORT, gatewayListenerPorts, hostInstallMode, hostListenerPorts, InstallInputError, LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER, LOOPBACK_BIND_HOST, requireInstallPort, resolveHostInstallPaths, type HostInstallMode } from "@cairn/contract/install-config";
import { parseCorpusConfig, shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { parseGithubRepository } from "./backup/git.ts";
import { selectSnapshotRoots } from "./host-install-corpus-paths.ts";
import { planWebhookRoute, type WebhookRoute, type WebhookRouteDecision } from "./webhook-route-plan.ts";
import { readFleetModelGatewayMode, type FleetModelGatewayMode } from "@cairn/sidecar/registry-install";
import { setWindowsCodexPath } from "./windows-codex-config.ts";
import { windowsHostConfig } from "./windows-host-config.ts";
import { addCodexUsageSettings } from "./codex-usage-settings.ts";
import { applyHostFleetGateway, gatewayAlreadyApplied, planHostFleetGateway } from "./fleet-model-gateway.ts";
import type { HostInstallRequest, ParsedHostInstallRequest, HostInstallContext } from "./install-types.ts";
import { serviceName } from "@cairn/host-service";
import { readInstallRecord } from "./host-install-record.ts";
import { classifyKeptTakeover, type InstallRecord } from "./install-shared-types.ts";
import { readOptionalText } from "./optional-text.ts";
import { installHome } from "./install-receipt-writes.ts";
import { hostReviewHistory } from "./review-history-setting.ts";
import { LEGACY_CORPUS_CHANGED, recheckLegacyCorpus, verifyLegacyCorpusRoot, type InstalledLegacyCorpus } from "./corpus-older-install.ts";
import { preflightLegacyCorpus } from "./corpus-preflight.ts";
import { definitionRoot } from "./definition-root.ts";
import { applyReleaseDecisions, decideReleaseFields, movedLines, pathRulesFor, previousReleaseRoot, unmatchedDetail, type ReleaseFieldDecision } from "./release-paths.ts";

export type HostPaths = ReturnType<typeof resolveHostInstallPaths>;
export type ConfigPlan = Readonly<{
  config: CairnConfigInput;
  configText: string;
  priorConfigText: string | undefined;
  localToWeb: boolean;
  publisherText: string;
  priorPublisherText: string | undefined;
  windowsPrior: Readonly<{ config: ConfigFileSnapshot; publisher: ConfigFileSnapshot }> | undefined;
  tunnelText: string | undefined;
  /** The webhook route decision over this config's final listeners; the tunnel routes the hostname only when accepted. */
  webhookRoute: WebhookRouteDecision;
  fleetModelGateway: FleetModelGatewayMode | undefined;
  /** The Codex usage settings this plan adds. */
  codexUsageAdded: string | undefined;
  /** The release folder this run installs from, saved on the record once the config is confirmed. */
  releaseRoot: string;
  /** Printed only after the committed config reads back as planned. */
  movedLines: readonly string[];
}>;

export { readOptionalText };

function requirePriorLegacyConfig(legacy: InstalledLegacyCorpus | undefined, priorConfigText: string | undefined, priorPublisherText: string | undefined): void {
  if (legacy !== undefined && (legacy.configText !== priorConfigText || legacy.publisherText !== priorPublisherText)) throw new Error(LEGACY_CORPUS_CHANGED);
}

export async function verifyLegacyHostPlan(context: Parameters<typeof preflightLegacyCorpus>[0] & Pick<HostInstallContext, "legacySetup">, plan: Pick<ConfigPlan, "config" | "priorConfigText" | "publisherText" | "priorPublisherText">): Promise<void> {
  if (context.legacySetup === undefined) return;
  const legacy = await preflightLegacyCorpus(context, context.legacySetup);
  if (legacy === undefined) return;
  try {
    requirePriorLegacyConfig(legacy, plan.priorConfigText, plan.priorPublisherText);
    const { config } = plan;
    const prior = JSON.parse(legacy.configText) as CairnConfigInput;
    const publisher = parseCorpusConfig(plan.publisherText);
    const priorPublisher = parseCorpusConfig(legacy.publisherText);
    const command = config.connector?.corpusMcpHost;
    const publisherCommand = config.connector?.corpusPublisher;
    if (config.daemon.nodeId !== legacy.record.nodeId || config.corpus?.canonicalNodeId !== legacy.record.nodeId
      || config.sidecar.fleet?.uplink === undefined || publisher === null || publisher.remoteUrl !== undefined
      || command === undefined || publisherCommand?.nodePath !== command.nodePath || publisherCommand.serverPath !== command.serverPath
      || config.corpus.databasePath !== prior.corpus?.databasePath || config.paths.corpusRoot !== prior.paths.corpusRoot
      || priorPublisher === null || publisher.corpusHome !== priorPublisher.corpusHome
      || publisher.canonical.host !== priorPublisher.canonical.host) throw new Error(LEGACY_CORPUS_CHANGED);
    await verifyLegacyCorpusRoot(legacy.record, config.corpus.authoringRoot, publisher.canonical.authoringRoot);
  } catch (error) { throw new Error(LEGACY_CORPUS_CHANGED, { cause: error }); }
}

export async function resolveHostInstallRequest(request: ParsedHostInstallRequest, environment: NodeJS.ProcessEnv, resumeDigest?: string | null): Promise<{ request: HostInstallRequest; retiring?: true } | { refused: string }> {
  const { nodeIdDefaulted, ...resolved } = request;
  const paths = resolveHostInstallPaths(environment, "");
  const takeover = await readTakeoverResume(paths.recordPath, resumeDigest);
  if (takeover?.kind === "conflict") return { refused: takeover.reason };
  const retiring = takeover?.kind === "retiring";
  const retirement = retiring ? { retiring: true as const } : {};
  const retry = retiring || takeover?.kind === "in-progress" ? takeover.marker.retry : undefined;
  const config = await readIdentityFile(paths.configPath);
  if ("refused" in config) return config;
  if (config.text !== undefined) {
    const problems: string[] = [];
    const saved = readExisting(config.text, paths.configPath, nodeIdDefaulted === true ? undefined : request.nodeId, problems, "installer");
    if (problems.length > 0) return { refused: problems.join("; ") };
    if (saved === undefined) return { refused: `invalid config ${paths.configPath}` };
    return { ...retirement, request: { ...savedTakeoverFlags(saved, retry, retiring || takeover?.kind === "in-progress"), ...resolved, nodeId: saved.daemon.nodeId } };
  }
  const record = await readIdentityFile(paths.recordPath);
  if ("refused" in record) return record;
  if (request.local === true && record.text !== undefined && await recordHasTunnelService(paths.recordPath)) {
    return { refused: "Cannot use --local with an existing tunnel service; run cairn uninstall first." };
  }
  if (nodeIdDefaulted && record.text !== undefined && retry?.nodeId === undefined) {
    return { refused: `${paths.configPath} is absent with an install record; supply the original --node-id` };
  }
  const nodeId = nodeIdDefaulted ? retry?.nodeId ?? resolved.nodeId : resolved.nodeId;
  if (retry?.nodeId !== undefined && nodeId !== retry.nodeId) return { refused: "The node ID differs from the recorded gateway takeover." };
  validateHostNodeId(nodeId);
  return { ...retirement, request: { ...retry, ...resolved, nodeId } };
}

function savedTakeoverFlags(saved: CairnConfigInput, retry: NonNullable<InstallRecord["keptGatewayRestore"]>["retry"], resuming: boolean) {
  if (!resuming) return {};
  const relayHostname = saved.tunnel.relayHostname ?? retry?.relayHostname;
  const modelGatewayMachine = saved.modelRelay?.gatewayNodeId ?? retry?.modelGatewayMachine;
  return { ...(retry?.launchDaemon === undefined ? {} : { launchDaemon: retry.launchDaemon }),
    ...(relayHostname === undefined || modelGatewayMachine === undefined ? {} : { relayHostname, modelGatewayMachine }) };
}

async function readTakeoverResume(path: string, resumeDigest: string | null | undefined) {
  if (resumeDigest === undefined) return undefined;
  const problems: string[] = [];
  const record = await readInstallRecord(path, problems);
  return problems.length ? { kind: "conflict" as const, reason: problems.join("; ") } : classifyKeptTakeover(resumeDigest, record);
}

async function readIdentityFile(path: string): Promise<{ text: string | undefined } | { refused: string }> {
  try { return { text: await readFile(path, "utf8") }; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { text: undefined } : { refused: `${path}: ${String(code)}` };
  }
}

function validHostNodeId(nodeId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(nodeId);
}

function validateHostNodeId(nodeId: string): void {
  if (!validHostNodeId(nodeId)) throw new Error("invalid --node-id");
}

function webAddressFlags(request: ParsedHostInstallRequest): string[] {
  const flags: string[] = [];
  const named = [
    ["--browser-origin", request.browserOrigin],
    ["--uplink-hostname", request.uplinkHostname],
    ["--tunnel-name", request.tunnelName],
    ["--tunnel-id", request.tunnelId],
    ["--tunnel-credentials-file", request.tunnelCredentialsFile],
    ["--access-team-domain", request.accessTeamDomain],
    ["--access-audience-tag", request.accessAudienceTag],
    ["--access-operator-email", request.accessOperatorEmail],
    ["--cloudflared", request.cloudflared],
    ["--relay-hostname", request.relayHostname],
    ["webhook hostname", request.webhookHostname],
    ["--model-gateway-machine", request.modelGatewayMachine],
    ["--model-gateway-kinds", request.modelGatewayKinds],
    ["--relay-port", request.relayPort],
  ] as const;
  for (const [flag, value] of named) if (value !== undefined) flags.push(flag);
  if (request.modelGateway === true) flags.push("--model-gateway");
  return flags;
}

function validateLocalFlag(request: ParsedHostInstallRequest): void {
  if (request.local !== true) return;
  const conflicts = webAddressFlags(request);
  if (conflicts.length > 0) throw new InstallInputError(`--local cannot be combined with ${conflicts.join(", ")}`);
}

export function validateHostFlags(request: ParsedHostInstallRequest): void {
  validateHostNodeId(request.nodeId);
  validateLocalFlag(request);
  const plain = ["reviewResearchHost", "tunnelName"] as const;
  for (const key of plain) {
    const value = request[key];
    if (value !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value)) throw new Error(`invalid ${key}`);
  }
  if (request.session !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(request.session)) throw new Error("invalid --session");
  validateAccessOperatorEmail(request);
  for (const [first, second] of [[request.tunnelId, request.tunnelCredentialsFile], [request.accessTeamDomain, request.accessAudienceTag]]) {
    if ((first === undefined) !== (second === undefined)) throw new Error("paired tunnel or Access flags must be given together");
  }
  if (request.tunnelId !== undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(request.tunnelId)) throw new Error("invalid --tunnel-id");
  if (request.tunnelCredentialsFile !== undefined && !isAbsolute(request.tunnelCredentialsFile)) throw new Error("--tunnel-credentials-file must be absolute");
  validateHostStatePaths(request);
  if (request.accessAudienceTag !== undefined && !/^[0-9a-f]{64}$/iu.test(request.accessAudienceTag)) throw new Error("invalid --access-audience-tag");
  validateHostnames(request);
  validateGatewayFlags(request);
  if (request.browserOrigin !== undefined) validateBrowserOrigin(request.browserOrigin);
  if (request.corpusRepository !== undefined && parseGithubRepository(request.corpusRepository) === undefined) throw new Error("invalid --corpus-repository (expected GitHub SSH repository)");
  validatePortFlags(request);
}

function validateHostStatePaths(request: ParsedHostInstallRequest): void {
  if (request.writeHostStateFile !== undefined && !isAbsolute(request.writeHostStateFile)) throw new Error("--write-host-state must be absolute");
  if (request.expectHostStateFile !== undefined && !isAbsolute(request.expectHostStateFile)) throw new Error("--expect-host-state must be absolute");
}

function validateAccessOperatorEmail(request: ParsedHostInstallRequest): void {
  if (request.accessOperatorEmail === undefined) return;
  if (request.accessTeamDomain === undefined || request.accessAudienceTag === undefined) throw new InstallInputError("--access-operator-email requires both Access flags");
  if (!isOperatorEmail(request.accessOperatorEmail.trim())) throw new InstallInputError("invalid --access-operator-email");
}

function validatePortFlags(request: ParsedHostInstallRequest): void {
  const ports = [["--sidecar-port", request.sidecarPort], ["--uplink-port", request.uplinkPort], ["--relay-port", request.relayPort]] as const;
  for (const [flag, port] of ports) {
    if (port === undefined) continue;
    try { requireInstallPort(port, flag); }
    catch (error) { throw new Error(error instanceof InstallInputError ? error.message : `invalid ${flag}`, { cause: error }); }
  }
  const given = ports.flatMap(([, port]) => port === undefined ? [] : [port]);
  if (new Set(given).size !== given.length) throw new Error("--sidecar-port, --uplink-port and --relay-port must differ");
}

function validateGatewayFlags(request: ParsedHostInstallRequest): void {
  if (request.modelGatewayMachine !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(request.modelGatewayMachine)) throw new Error("invalid --model-gateway-machine");
  if ((request.modelGatewayMachine === undefined) !== (request.relayHostname === undefined)) throw new Error("--model-gateway-machine and --relay-hostname must be given together");
  if (request.modelGatewayKinds !== undefined && request.modelGatewayMachine === undefined) throw new Error("--model-gateway-kinds needs --model-gateway-machine and --relay-hostname");
  if (request.modelGateway === true && request.modelGatewayMachine !== request.nodeId) throw new Error("--model-gateway on a host needs --model-gateway-machine naming this host");
}

function validateHostnames(request: ParsedHostInstallRequest): void {
  for (const [flag, value] of [["--uplink-hostname", request.uplinkHostname], ["--access-team-domain", request.accessTeamDomain], ["--relay-hostname", request.relayHostname], ["webhook hostname", request.webhookHostname]]) {
    if (value !== undefined && !validHostname(value)) throw new Error(`invalid ${flag}`);
  }
}

function validateBrowserOrigin(origin: string): void {
  const parsed = URL.canParse(origin) ? new URL(origin) : undefined;
  if (parsed === undefined || !["http:", "https:"].includes(parsed.protocol) || parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "" || parsed.username !== "" || parsed.password !== "") {
    throw new Error("the browser origin must be an origin only, with no path, query or credentials");
  }
}

function validHostname(value: string): boolean {
  return value.length <= 253 && value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(label));
}

export async function validateSavedHostValues(request: HostInstallRequest, paths: HostPaths, operations?: ConfigWriteOperations): Promise<readonly string[]> {
  const problems: string[] = [];
  const uplinkHostname = request.uplinkHostname === undefined
    ? await readSavedField(paths.configPath, ["tunnel", "uplinkHostname"], problems, operations)
    : undefined;
  const remoteUrl = request.corpusRepository === undefined
    ? await readSavedField(paths.publisherConfigPath, ["remoteUrl"], problems, operations)
    : undefined;
  validateInheritedValues(request, paths, uplinkHostname, remoteUrl, problems);
  return problems;
}

async function readSavedField(path: string, keys: readonly string[], problems: string[], operations?: ConfigWriteOperations): Promise<unknown> {
  const text = operations?.readSnapshot === undefined ? await readOptionalText(path) : (await readConfigFileSnapshot(path, undefined, operations)).text;
  if (text === undefined) return undefined;
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { problems.push(`${path} is not valid JSON`); return undefined; }
  for (const key of keys) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function validateInheritedValues(request: HostInstallRequest, paths: HostPaths, uplinkHostname: unknown, remoteUrl: unknown, problems: string[]): void {
  if (request.uplinkHostname === undefined && uplinkHostname !== undefined && (typeof uplinkHostname !== "string" || !validHostname(uplinkHostname))) {
    problems.push(`${paths.configPath}:tunnel.uplinkHostname is invalid; replace it with --uplink-hostname`);
  }
  if (request.corpusRepository === undefined && remoteUrl !== undefined && (typeof remoteUrl !== "string" || parseGithubRepository(remoteUrl) === undefined)) {
    problems.push(`${paths.publisherConfigPath}:remoteUrl is invalid; replace it with --corpus-repository (expected GitHub SSH repository)`);
  }
}

async function readPriorHostPlan(request: HostInstallRequest, context: HostInstallContext, paths: HostPaths) {
  const legacy = context.legacySetup === undefined ? undefined : await recheckLegacyCorpus(context.environment, context.legacySetup.expected);
  const operations = context.writeOperations;
  const windowsPrior = context.platform === "win32" && operations?.readSnapshot !== undefined ? {
    config: await readConfigFileSnapshot(paths.configPath, undefined, operations),
    publisher: await readConfigFileSnapshot(paths.publisherConfigPath, undefined, operations),
  } : undefined;
  const priorConfigText = windowsPrior === undefined ? await readOptionalText(paths.configPath) : windowsPrior.config.text;
  const priorPublisherText = windowsPrior === undefined ? await readOptionalText(paths.publisherConfigPath) : windowsPrior.publisher.text;
  requirePriorLegacyConfig(legacy, priorConfigText, priorPublisherText);
  if (legacy !== undefined && request.corpus !== undefined) {
    try { await verifyLegacyCorpusRoot(legacy.record, request.corpus.authoringRoot, legacy.root); }
    catch (error) { throw new Error(LEGACY_CORPUS_CHANGED, { cause: error }); }
    if (request.corpus.databasePath !== (JSON.parse(legacy.configText) as CairnConfigInput).corpus?.databasePath) throw new Error(LEGACY_CORPUS_CHANGED);
  }
  return { legacy, priorConfigText, priorPublisherText, windowsPrior };
}

function hostPlanIdentity(request: HostInstallRequest, existing: CairnConfigInput | undefined, problems: string[]) {
  const browserOrigin = request.browserOrigin ?? existing?.sidecar.allowedOrigins.findLast((origin) => new URL(origin).hostname === existing.tunnel.browserHostname);
  const uplinkHostname = request.uplinkHostname ?? existing?.tunnel.uplinkHostname;
  const reviewResearchHost = request.reviewResearchHost ?? existing?.fleet?.reviewResearchHostNodeId;
  for (const [key, value] of Object.entries({ browserOrigin, uplinkHostname, reviewResearchHost })) if (value === undefined) problems.push(`missing ${key}`);
  if (existing === undefined && browserOrigin === undefined && uplinkHostname === undefined) problems.push("Use --local for setup on this computer only.");
  return browserOrigin === undefined || uplinkHostname === undefined || reviewResearchHost === undefined ? undefined : { browserOrigin, uplinkHostname, reviewResearchHost };
}

async function recordHasTunnelService(recordPath: string): Promise<boolean> {
  const recordProblems: string[] = [];
  const record = await readInstallRecord(recordPath, recordProblems);
  return recordProblems.length === 0 && Object.keys(record.services).some((name) => name.endsWith(".tunnel"));
}

const webIdentity = ({ browserOrigin, uplinkHostname, accessTeamDomain, accessAudienceTag, accessOperatorEmail }: HostInstallRequest) =>
  ({ browserOrigin, uplinkHostname, accessTeamDomain, accessAudienceTag, accessOperatorEmail });
export function plannedHostMode(request: HostInstallRequest, existingMode: HostInstallMode | undefined): HostInstallMode {
  return request.local === true || existingMode === "local" && request.tunnelId === undefined &&
    Object.values(webIdentity(request)).every(value => value === undefined) ? "local" : "web-address";
}
type ConfigPlanStage = "check" | "services" | "webhook";

function checkUpgradeSettings(request: HostInstallRequest, stage: ConfigPlanStage, problems: string[]): boolean {
  const browser = URL.parse(request.browserOrigin ?? "");
  if (request.updateHold === true) problems.push("A local host upgrade cannot run with --update-hold.");
  if (request.browserOrigin !== undefined && (browser === null || browser.protocol !== "https:" || /(?:^|\.)localhost\.?$|^(?:127\.(?:\d+\.){2}\d+$|\[)/iu.test(browser.hostname))) problems.push("A local host upgrade requires a public HTTPS browser origin.");
  const gatewayInputs = [request.modelGatewayMachine, request.modelGatewayKinds, request.gatewayClientPorts, request.relayHostname, request.relayPort];
  if (request.modelGateway || request.dropGatewayKinds || request.removeGemini || gatewayInputs.some(value => value !== undefined)) problems.push("Set up model gateways after adding the web address.");
  const required = stage === "webhook" ? { browserOrigin: request.browserOrigin, uplinkHostname: request.uplinkHostname }
    : { ...webIdentity(request), ...(stage === "services" ? { tunnelId: request.tunnelId, tunnelCredentialsFile: request.tunnelCredentialsFile } : {}) };
  const missing = Object.keys(required).filter(key => required[key as keyof typeof required] === undefined);
  if (missing.length > 0) problems.push(`A local host upgrade requires complete web address settings; missing ${missing.join(", ")}.`);
  return problems.length === 0;
}

function planDesiredHostConfig(request: HostInstallRequest, existing: CairnConfigInput | undefined, context: HostInstallContext, paths: HostPaths, session: string | undefined, problems: string[], hasTunnelRecord: boolean, stage: ConfigPlanStage): CairnConfigInput | undefined {
  const existingMode: HostInstallMode | undefined = existing === undefined ? undefined : hostInstallMode(existing);
  const mode = plannedHostMode(request, existingMode);
  const webFlags = webAddressFlags(request);
  if (existingMode === "local" && mode === "local" && webFlags.length > 0) {
    problems.push(`Cannot use ${webFlags.join(", ")} on a local host; uninstall first.`);
    return undefined;
  }
  if (existingMode === "web-address" && request.local === true) {
    problems.push("Cannot use --local on a web-address host; uninstall first.");
    return undefined;
  }
  if (existingMode === "local" && mode === "web-address" && !checkUpgradeSettings(request, stage, problems)) return undefined;
  if (hasTunnelRecord) {
    const action = request.local === true ? "use --local" : { local: "keep local host mode", "web-address": "upgrade a local host" }[mode];
    problems.push(`Cannot ${action} with an existing tunnel service; run cairn uninstall first.`);
    return undefined;
  }
  const sharedInputs = {
    nodeId: request.nodeId,
    environment: context.environment,
    repositoryRoot: definitionRoot(context).root,
    nodeProgram: context.nodeProgram ?? process.execPath,
    connectorLabel: `${context.servicePrefix}connector`,
    ...(session === undefined ? {} : { session }),
    ports: savedPorts(request, existing),
  };
  if (mode === "local") {
    if (problems.length > 0) return undefined;
    const reviewResearchHostNodeId = request.reviewResearchHost ?? existing?.fleet?.reviewResearchHostNodeId ?? request.nodeId;
    return buildDesiredHostConfig({ hostMode: "local", ...sharedInputs, reviewResearchHostNodeId }, context, paths, problems);
  }
  const identity = hostPlanIdentity(request, existing, problems);
  if (identity === undefined || problems.length > 0) return undefined;
  return buildDesiredHostConfig({
    ...sharedInputs, ...identity,
    tunnelName: request.tunnelName ?? (existing?.tunnel.name === LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER ? undefined : existing?.tunnel.name) ?? DEFAULT_INSTALL_TUNNEL_NAME,
    reviewResearchHostNodeId: identity.reviewResearchHost,
  }, context, paths, problems);
}

export async function planHostConfig(request: HostInstallRequest, context: HostInstallContext, paths: HostPaths, problems: string[], stage: ConfigPlanStage = "check"): Promise<ConfigPlan | undefined> {
  if (Object.hasOwn(request, "nodeIdDefaulted")) { problems.push("host install request must resolve nodeIdDefaulted before planning"); return undefined; }
  const { legacy, priorConfigText, priorPublisherText, windowsPrior } = await readPriorHostPlan(request, context, paths);
  const existing = readExisting(priorConfigText, paths.configPath, request.nodeId, problems);
  const publisher = readPublisher(priorPublisherText, paths.publisherConfigPath, request, problems);
  const session = request.session ?? existing?.daemon.session;
  if (windowsSessionProblem(session, context.platform)) problems.push("Windows host install supports only herdr's default session; remove daemon.session from the saved config");
  if (problems.length > 0) return undefined;
  validateCorpusDataPaths(request, existing, paths.configPath, problems);
  let roots;
  try { roots = await selectSnapshotRoots(existing, publisher === undefined ? undefined : parseCorpusConfig(priorPublisherText!)!, paths, request.corpus?.authoringRoot); }
  catch (error) { problems.push(legacy !== undefined ? LEGACY_CORPUS_CHANGED : error instanceof Error ? error.message : "cannot resolve snapshot roots"); return undefined; }
  validateInheritedValues(request, paths, request.uplinkHostname ?? existing?.tunnel.uplinkHostname, request.corpusRepository ?? publisher?.remoteUrl, problems);
  const hasTunnelRecord = request.local === true || existing?.sidecar.hostMode === "local" ? await recordHasTunnelService(paths.recordPath) : false;
  const desired = planDesiredHostConfig(request, existing, context, paths, session, problems, hasTunnelRecord, stage);
  if (desired === undefined) return undefined;
  desired.paths.corpusRoot = roots.corpusRoot;
  desired.corpus = { ...desired.corpus, ...request.corpus,
    authoringRoot: request.corpus?.authoringRoot ?? existing?.corpus?.authoringRoot ?? parseCorpusConfig(priorPublisherText ?? "")?.canonical.authoringRoot ?? paths.authoringRoot,
  };
  const releaseDecisions = await planReleaseDecisions(existing, desired, request, context, paths);
  const config = mergeHostConfig(existing, desired, request, releaseDecisions, problems);
  // Allowing bypass exposes the option without selecting it for an agent.
  config.connector!.allowBypass = request.allowBypass ?? existing?.connector?.allowBypass ?? (existing === undefined);
  const codexProblems = await setWindowsCodexPath(config, context.platform, context.resolveCli, problems);
  codexProblems.forEach(context.warn ?? context.print ?? console.warn);
  const fleetModelGateway = planAndApplyHostFleetGateway(request, existing, config, paths, problems);
  const codexUsageAdded = context.restoreKeptGateway === true ? undefined : await addCodexUsageSettings(config, existing, request, context, paths.cairnState, problems);
  addReviewHistory(config, request, context);
  applyWebhookHostname(config, request);
  checkListeningPorts(config, request, problems);
  const webhookRoute = planInstalledWebhookRoute(config, request, problems);
  const publisherText = planPublisher(publisher, paths, roots.corpusHome, desired.corpus.authoringRoot!, problems);
  const authoringRoot = parseCorpusConfig(publisherText)!.canonical.authoringRoot;
  config.corpus = { ...config.corpus,
    authoringRoot: config.corpus?.authoringRoot ?? authoringRoot,
    databasePath: config.corpus?.databasePath ?? desired.corpus.databasePath,
  };
  if (request.tunnelCredentialsFile !== undefined) {
    try { if (!(await lstat(request.tunnelCredentialsFile)).isFile()) problems.push("tunnel.credentialsFile must be a regular file"); }
    catch { problems.push("cannot inspect tunnel.credentialsFile"); }
  }
  const localToWeb = existing?.sidecar.hostMode === "local" && hostInstallMode(config) === "web-address";
  return { config, configText: serializeConfig(config, paths.configPath), priorConfigText, localToWeb, publisherText, priorPublisherText, windowsPrior, tunnelText: renderTunnelConfig(config, "route" in webhookRoute ? webhookRoute.route : undefined), webhookRoute, fleetModelGateway, codexUsageAdded,
    releaseRoot: hostReleaseRoot(context), movedLines: movedLines(releaseDecisions) };
}

function addReviewHistory(config: CairnConfigInput, request: HostInstallRequest, context: HostInstallContext): void {
  if (request.keepReviewHistory !== true || config.reviewHistory !== undefined) return;
  const reviewHistory = hostReviewHistory(request.nodeId, installHome(context.environment, context.platform));
  if (reviewHistory !== undefined) config.reviewHistory = reviewHistory;
}

/** The root the config's release fields and record.releaseRoot name: `releases\current` in link mode. */
function hostReleaseRoot(context: HostInstallContext): string {
  const { root, link } = definitionRoot(context);
  return link === undefined ? pathRulesFor(context.platform).resolve(root) : root;
}

/** An unreadable record leaves no previous release; install itself refuses that record before writing. */
async function planReleaseDecisions(existing: CairnConfigInput | undefined, desired: CairnConfigInput, request: HostInstallRequest, context: HostInstallContext, paths: HostPaths): Promise<readonly ReleaseFieldDecision[]> {
  if (existing === undefined) return [];
  const supervisor = desired.connector?.supervisor;
  const rules = pathRulesFor(context.platform);
  const recordProblems: string[] = [];
  const record = await readInstallRecord(paths.recordPath, recordProblems);
  const previous = recordProblems.length > 0 || supervisor === undefined || supervisor === null ? undefined : previousReleaseRoot(record, serviceName(supervisor), rules);
  return decideReleaseFields(existing, hostReleaseRoot(context), previous, request.overwrite, rules);
}

function validateCorpusDataPaths(request: HostInstallRequest, existing: CairnConfigInput | undefined, configPath: string, problems: string[]): void {
  if (request.corpus === undefined || existing?.corpus === undefined) return;
  for (const key of ["authoringRoot", "databasePath"] as const) {
    if (existing.corpus[key] !== undefined && existing.corpus[key] !== request.corpus[key]) problems.push(`corpus.${key} in ${configPath} cannot change`);
  }
}

/** The fleet choice for this run, written into the planned config; undefined when it refused. */
function planAndApplyHostFleetGateway(request: HostInstallRequest, existing: CairnConfigInput | undefined, config: CairnConfigInput, paths: HostPaths, problems: string[]): FleetModelGatewayMode | undefined {
  const previousBalancers = existing?.modelRelay === undefined ? undefined : existing.modelRelay.balancers ?? DEFAULT_MODEL_BALANCER_IDS;
  const balancers = request.modelGatewayKinds ?? previousBalancers ?? MODEL_BALANCER_IDS;
  const fleet = planHostFleetGateway(request, existing, readFleetModelGatewayMode(paths.recordPath), problems,
    (asked) => existing !== undefined && gatewayAlreadyApplied(existing, asked, request, paths.cairnState, balancers));
  if (previousBalancers !== undefined && request.modelGatewayKinds !== undefined && !request.overwrite && request.dropGatewayKinds !== true
    && previousBalancers.some((kind) => !balancers.some((selected) => selected === kind))) problems.push("removing a gateway kind requires --overwrite");
  if (fleet !== undefined) applyHostFleetGateway(config, fleet, request, paths.cairnState, problems, balancers);
  return fleet?.mode;
}

/** A flag that collides with a saved port reaches the builder; it refuses like every other plan problem. */
function buildDesiredHostConfig(inputs: Parameters<typeof buildHostInstallConfig>[0], context: HostInstallContext, paths: HostPaths, problems: string[]): CairnConfigInput | undefined {
  try {
    const desired = buildHostInstallConfig(inputs);
    return context.platform === "win32" ? windowsHostConfig(desired, paths.herdr, `${context.servicePrefix}connector`.toLowerCase()) : desired;
  } catch (error) {
    if (!(error instanceof InstallInputError)) throw error;
    problems.push(error.message);
    return undefined;
  }
}

/** The route plan over this config's final listeners. A saved route it refuses stays off; a newly requested one refuses the install. */
function planInstalledWebhookRoute(config: CairnConfigInput, request: HostInstallRequest, problems: string[]): WebhookRouteDecision {
  const decision = planWebhookRoute({ requested: config.tunnel.webhookHostname, final: { config, ports: listenerPorts(config, request) } });
  if ("refused" in decision && request.webhookHostname !== undefined) problems.push(decision.refused);
  return decision;
}

function sidecarListenerPorts(config: CairnConfigInput): number[] {
  return [config.sidecar.port, config.sidecar.fleet?.uplink?.port, config.modelRelay?.port].filter((port) => port !== undefined);
}

function isGatewayMachine(config: CairnConfigInput, request: HostInstallRequest): boolean {
  return request.modelGateway === true || config.modelRelay?.gatewayNodeId === request.nodeId;
}

/** Every loopback port this install's listeners hold, as the config will be written. */
function listenerPorts(config: CairnConfigInput, request: HostInstallRequest): number[] {
  return hostListenerPorts(config, { gatewayMachine: isGatewayMachine(config, request) });
}

/** On a gateway fleet a chosen port cannot be one the gateway holds; the containers start after the config is written. */
function checkListeningPorts(config: CairnConfigInput, request: HostInstallRequest, problems: string[]): void {
  const listening = sidecarListenerPorts(config);
  if (new Set(listening).size !== listening.length) problems.push("the sidecar, uplink and relay ports must differ");
  for (const port of gatewayListenerPorts(config, isGatewayMachine(config, request))) {
    if (listening.includes(port)) problems.push(`port ${port} is the model gateway's; choose another sidecar, uplink or relay port`);
  }
}

/** The ports this run writes: a flag, else the saved port, else (left undefined) the default. */
function savedPorts(request: HostInstallRequest, existing: CairnConfigInput | undefined): Readonly<{ sidecar?: number; uplink?: number }> {
  const sidecar = request.sidecarPort ?? existing?.sidecar.port;
  const uplink = request.uplinkPort ?? existing?.sidecar.fleet?.uplink?.port;
  return { ...(sidecar === undefined ? {} : { sidecar }), ...(uplink === undefined ? {} : { uplink }) };
}

export async function verifyCommittedHostConfigs(paths: HostPaths, configText: string, publisherText: string): Promise<void> {
  const committedConfig = JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
  const committedPublisher = JSON.parse(await readFile(paths.publisherConfigPath, "utf8")) as unknown;
  configSchema.parse(committedConfig);
  const publisher = parseCorpusConfig(JSON.stringify(committedPublisher));
  if (publisher === null || JSON.stringify(committedConfig) !== JSON.stringify(JSON.parse(configText)) || JSON.stringify(committedPublisher) !== JSON.stringify(JSON.parse(publisherText))) {
    throw new Error("committed host or publisher config differs from its validated plan");
  }
  await selectSnapshotRoots(committedConfig, publisher, paths);
}

function windowsSessionProblem(session: string | undefined, platform: NodeJS.Platform): boolean {
  return platform === "win32" && session !== undefined && session !== "default";
}

function planPublisher(publisher: ReturnType<typeof readPublisher>, paths: HostPaths, corpusHome: string, authoringRoot: string, problems: string[]): string {
  const proposed = {
    ...publisher,
    canonical: publisher?.canonical ?? { host: shortHostname(), authoringRoot },
    corpusHome,
    fetchIntervalMinutes: publisher?.fetchIntervalMinutes ?? 5,
    freshnessWindowMinutes: publisher?.freshnessWindowMinutes ?? 15,
  };
  delete proposed.remoteUrl;
  const text = `${JSON.stringify(proposed, null, 2)}\n`;
  if (parseCorpusConfig(text) === null) problems.push(`invalid ${paths.publisherConfigPath}`);
  return text;
}

function readExisting(text: string | undefined, path: string, nodeId: string | undefined, problems: string[], wording: "planner" | "installer" = "planner"): CairnConfigInput | undefined {
  if (text === undefined) return undefined;
  try {
    const raw: unknown = JSON.parse(text);
    if (typeof raw === "object" && raw !== null && Object.hasOwn(raw, RETIRED_AGENT_CREDENTIALS_KEY)) {
      problems.push(`${wording === "installer" ? "config " : ""}${path} names ${RETIRED_AGENT_CREDENTIALS_KEY}${wording === "planner" ? "; remove it during the wipe-and-reinstall" : ""}`);
      return undefined;
    }
    const checked = configSchema.safeParse(raw);
    if (!checked.success) { problems.push(`invalid config ${path}`); return undefined; }
    if (checked.data.sidecar.fleet === undefined) problems.push(`${path} is a member config`);
    if (wording === "installer" && !validHostNodeId(checked.data.daemon.nodeId)) { problems.push(`${path}:daemon.nodeId is invalid`); return undefined; }
    if (nodeId !== undefined && checked.data.daemon.nodeId !== nodeId) problems.push(`${path}:daemon.nodeId cannot change`);
    return raw as CairnConfigInput;
  } catch { problems.push(wording === "installer" ? `invalid config ${path}` : `${path} is not valid JSON`); return undefined; }
}

function readPublisher(text: string | undefined, path: string, request: HostInstallRequest, problems: string[]): Record<string, unknown> & { remoteUrl?: string; fetchIntervalMinutes?: number; freshnessWindowMinutes?: number } | undefined {
  if (text === undefined) return undefined;
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("object required");
    if (typeof raw.remoteUrl === "string" && request.corpusRepository !== undefined && raw.remoteUrl !== request.corpusRepository) problems.push(`${path}:remoteUrl cannot change (one corpus repository)`);
    if (parseCorpusConfig(text) === null) problems.push(`invalid ${path}; --overwrite cannot repair saved publisher config`);
    return raw;
  } catch { problems.push(`${path} is not valid JSON`); return undefined; }
}

type ConfigPath = {
  [RootKey in keyof CairnConfigInput]-?: readonly [RootKey, keyof NonNullable<CairnConfigInput[RootKey]>]
}[keyof CairnConfigInput] | readonly ["sidecar", "fleet", keyof NonNullable<CairnConfigInput["sidecar"]["fleet"]>]
  | readonly ["sidecar", "access", "operatorEmail"]
  | readonly ["connector", "paths", "stateRoot"];

const OWNED_CONFIG_PATHS = [
  ["daemon", "session"], ["daemon", "baseUrl"], ["daemon", "stateFeedUrl"], ["fleet", "reviewResearchHostNodeId"],
  ["tunnel", "name"], ["tunnel", "browserHostname"], ["tunnel", "uplinkHostname"],
  ["sidecar", "bindHost"], ["sidecar", "port"], ["sidecar", "helloTimeoutMilliseconds"], ["sidecar", "webBuildDirectory"], ["sidecar", "fleet", "uplink"],
  // Own only stateRoot so overwrite preserves the operator's spawnRoot.
  ["connector", "paths", "stateRoot"], ["connector", "uplink"], ["connector", "daemon"], ["connector", "session"], ["connector", "supervisor"], ["connector", "corpusMcpHost"],
  ["paths", "sessionRoot"], ["paths", "corpusRoot"],
] as const satisfies readonly ConfigPath[];

function mergeHostConfig(existing: CairnConfigInput | undefined, desired: CairnConfigInput, request: HostInstallRequest, releaseDecisions: readonly ReleaseFieldDecision[], problems: string[]): CairnConfigInput {
  existing ??= desired;
  const result = structuredClone(existing) as unknown as Record<string, unknown>;
  problems.push(...applyReleaseDecisions(result, releaseDecisions));
  const details = new Map<string, string>([
    ["sidecar.webBuildDirectory", unmatchedDetail(releaseDecisions, "sidecar.webBuildDirectory")],
    ["connector.corpusMcpHost", unmatchedDetail(releaseDecisions, "connector.corpusMcpHost.serverPath")],
  ]);
  const localToWeb = hostInstallMode(existing) === "local" && hostInstallMode(desired) === "web-address";
  for (const path of OWNED_CONFIG_PATHS) {
    const replacingPlaceholder = localToWeb && path[0] === "tunnel" && path[1] === "name" && existing.tunnel.name === LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER;
    setOwned(result, path, getPath(desired, path), request.overwrite || replacingPlaceholder, problems, details.get(path.join(".")));
  }
  // Compare host kind rather than the raw field so an explicit "web-address" stays intact on reruns.
  if (hostInstallMode(desired) === "local") setPath(result, ["sidecar", "hostMode"], "local");
  if (localToWeb) setPath(result, ["sidecar", "hostMode"], undefined);
  if (request.tunnelId !== undefined) {
    setOwned(result, ["tunnel", "id"], request.tunnelId, request.overwrite, problems);
    setOwned(result, ["tunnel", "credentialsFile"], request.tunnelCredentialsFile, request.overwrite, problems);
  }
  if (request.accessTeamDomain !== undefined) {
    setOwned(result, ["sidecar", "access"], { ...existing.sidecar.access,
      teamDomain: request.accessTeamDomain, audienceTag: request.accessAudienceTag }, request.overwrite, problems);
  }
  if (request.accessOperatorEmail !== undefined) {
    setOwned(result, ["sidecar", "access", "operatorEmail"], request.accessOperatorEmail.trim(), request.overwrite, problems);
  }
  const desiredHttpsOrigins = new Map(desired.sidecar.allowedOrigins.map(origin => new URL(origin))
    .filter(origin => origin.protocol === "https:").map(origin => [origin.hostname, origin.origin]));
  const retainedOrigins = existing.sidecar.allowedOrigins.map(origin => {
    const url = URL.parse(origin);
    return url?.protocol === "https:" ? desiredHttpsOrigins.get(url.hostname) ?? origin : origin;
  });
  setPath(result, ["sidecar", "allowedOrigins"], localToWeb ? desired.sidecar.allowedOrigins : [...new Set([...retainedOrigins, ...desired.sidecar.allowedOrigins])]);
  const members = new Map(existing.sidecar.fleet?.machines.map((row) => [row.nodeId, row]) ?? []);
  for (const row of desired.sidecar.fleet?.machines ?? []) {
    const previous = members.get(row.nodeId);
    if (previous !== undefined && previous.credentialPath !== row.credentialPath && !request.overwrite) problems.push("sidecar.fleet.machines host credentialPath requires --overwrite");
    members.set(row.nodeId, { ...previous, ...row });
  }
  setPath(result, ["sidecar", "fleet", "machines"], [...members.values()]);
  return result as unknown as CairnConfigInput;
}

function setOwned(object: Record<string, unknown>, path: ConfigPath, value: unknown, overwrite: boolean, problems: string[], detail = ""): void {
  const previous = getPath(object, path);
  if (previous !== undefined && JSON.stringify(previous) !== JSON.stringify(value) && !overwrite) problems.push(`${path.join(".")} requires --overwrite${detail}`);
  setPath(object, path, value);
}

function getPath(object: unknown, path: ConfigPath): unknown {
  let value = object;
  for (const key of path) {
    if (typeof value !== "object" || value === null) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function setPath(object: Record<string, unknown>, path: ConfigPath, value: unknown): void {
  const parts = [...path];
  const last = parts.pop()!;
  let target = object;
  for (const key of parts) {
    const next = target[key];
    if (typeof next !== "object" || next === null) target[key] = {};
    target = target[key] as Record<string, unknown>;
  }
  if (value === undefined) delete target[last];
  else target[last] = value;
}

export function renderTunnelConfig(config: CairnConfigInput, webhookRoute?: WebhookRoute): string | undefined {
  const tunnel = config.tunnel;
  if (tunnel.id === undefined || tunnel.credentialsFile === undefined) return undefined;
  const uplink = config.sidecar.fleet?.uplink;
  if (uplink === undefined) throw new Error("missing sidecar.fleet.uplink");
  return [
    `tunnel: ${JSON.stringify(tunnel.id)}`, `credentials-file: ${JSON.stringify(tunnel.credentialsFile)}`, "ingress:",
    `  - hostname: ${JSON.stringify(tunnel.browserHostname)}`, `    service: http://${config.sidecar.bindHost}:${config.sidecar.port}`,
    `  - hostname: ${JSON.stringify(tunnel.uplinkHostname)}`, `    service: http://${uplink.bindHost}:${uplink.port}`,
    ...relayIngress(config), ...webhookRoute === undefined ? [] : [`  - hostname: ${JSON.stringify(webhookRoute.hostname)}`, `    service: http://${LOOPBACK_BIND_HOST}:${webhookRoute.port}`],
    "  - service: http_status:404", "",
  ].join("\n");
}

/** The relay hostname is served like the uplink hostname: machine credentials, no Access login. */
function relayIngress(config: CairnConfigInput): readonly string[] {
  const relay = config.modelRelay;
  const hostname = config.tunnel.relayHostname;
  if (relay === undefined || hostname === undefined) return [];
  return [`  - hostname: ${JSON.stringify(hostname)}`, `    service: http://${relay.bindHost}:${relay.port}`];
}

/** Writes the requested hostname; the route plan below it decides whether the tunnel routes it. A saved webhook block stays as written. */
function applyWebhookHostname(config: CairnConfigInput, request: HostInstallRequest): void {
  if (request.webhookHostname === undefined) return;
  config.tunnel.webhookHostname = request.webhookHostname;
  config.sidecar.webhooks ??= { port: DEFAULT_INSTALL_WEBHOOK_PORT };
}

export const checkCutoverDirectories = (paths: HostPaths, problems: string[], platform: NodeJS.Platform, localToWeb = true) =>
  localToWeb && platform !== "win32" ? checkSecretDirectories(paths, problems, true) : Promise.resolve();
export async function checkSecretDirectories(paths: HostPaths, problems: string[], includeConfig = false): Promise<void> {
  for (const path of [paths.cairnState, dirname(paths.credentialPath), dirname(paths.keyPath), ...(includeConfig ? [dirname(paths.configPath)] : [])]) {
    try {
      const stats = await lstat(path);
      if (!stats.isDirectory()) problems.push(`${path}: secret path must be a real directory`);
      else if (includeConfig && process.getuid !== undefined && stats.uid !== process.getuid()) problems.push(`${path}: secret directory has a different owner`);
      else if ((stats.mode & 0o077) !== 0) {
        const mode = (stats.mode & 0o7777).toString(8).padStart(4, "0");
        const quotedPath = `'${path.replaceAll("'", "'\\''")}'`;
        problems.push(`${path}: mode ${mode}, run chmod 700 ${quotedPath}`);
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") problems.push(`cannot inspect ${path}`); }
  }
}

export async function sweepWriterTemps(targets: readonly string[]): Promise<void> {
  for (const target of targets) {
    const escaped = basename(target).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const pattern = new RegExp(`^${escaped}\\.[0-9]+\\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\.tmp$`, "u");
    let entries: string[];
    try { entries = await readdir(dirname(target)); }
    // eslint-disable-next-line preserve-caught-error -- sweepWriterTemps keeps filesystem details out of the public failure.
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw new Error(`cannot sweep ${dirname(target)}`); }
    for (const entry of entries) if (pattern.test(entry)) await unlink(`${dirname(target)}/${entry}`);
  }
}
