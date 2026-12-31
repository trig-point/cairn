import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, rm } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { basename, dirname, join, resolve, isAbsolute } from "node:path";
import type { CairnConfigInput, ConfigEnvironment } from "@cairn/contract/config";
import { MEMBER_INSTALL_SERVICE_PREFIX, resolveMemberInstallPaths, resolveSetupAnswersPath, resolveSetupLockPath } from "@cairn/contract/install-config";
import { parseMachineCredential } from "@cairn/contract/fleet";
import { readCurrentProcessRecord } from "@cairn/connector";
import { createLaunchdServiceManager, darwinProcessGone, protectInstallLock, qualifyDarwinConnector, tryTakeRunLock, type RunLock,
  type DarwinConnectorQualification, type DarwinConnectorQualificationRequest, type QualifiedDarwinConnector } from "@cairn/host-service";
import { fleetGatewayChangePath, fleetModeRecordPath, keepingRecorded, readFleetModeRecord } from "@cairn/sidecar/registry-install";
import { ROLES, applyMemberHandoff, readFileIdentity, readMemberHandoffJournal } from "./member-handoff-transaction.ts";
import { memberHandoffPath } from "./member-handoff-guard.ts";
import { installMoveRefusal } from "./install-move-refusal.ts";
import { handoffLaunchd } from "./member-handoff-launchd.ts";
import { handoffDeadline, prepareHandoffCa, probeMemberQualification, waitForHandoff } from "./member-handoff-readiness.ts";
import { retainGatewayClientPorts, parseSetupAnswers, type SetupAnswers } from "./setup-answer-schema.ts";
import { decodeConfigBytes, memberConfigCopyPattern } from "./member-config-copy.ts";
import { renderMemberConfig } from "./member-config-render.ts";
import { decideMemberGateway, fleetModeFor, staleGatewayProblem, gatewayClientPorts, memberGatewayBlock, type GatewayClientPorts } from "./fleet-model-gateway.ts";
import { socketPath } from "./member-install-record.ts";
import { digest } from "./host-install-record.ts";
import { checkMemberPathAncestors, checkMemberPaths, contained } from "./member-install-materials.ts";
import { classifyMemberHandoffConfig } from "./member-handoff-config.ts";
import { inspectAgentEnvironment } from "@cairn/agent-environment";
import { receiptPath } from "@cairn/contract/install-receipt";
import { loadReceipt } from "./uninstall-receipt.ts";
import { prepareAdoptedMemberRecord } from "./adopted-member-record.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { installWait } from "./install-progress.ts";
import { canonicalAgentKinds } from "./installed-agent-commands.ts";
import { supervisedServicePid } from "./service-log-child.ts";

const label = MEMBER_INSTALL_SERVICE_PREFIX + "connector";
const herdrLabel = MEMBER_INSTALL_SERVICE_PREFIX + "herdr";
const target = { kind: "launchd", label } as const;
const json = (value: unknown): string => JSON.stringify(value, null, 2) + "\n";

type Request = Readonly<{
  environment: ConfigEnvironment;
  platform?: NodeJS.Platform;
  repositoryRoot: string;
  qualification: DarwinConnectorQualificationRequest;
  answers: SetupAnswers;
  preservedPaths: readonly string[];
  print: (line: string) => void;
  clock?: AdmissionClock;
}>;

function need(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error(message);
}

function requireQualifiedConnector(evidence: DarwinConnectorQualification,
  jobs: Pick<DarwinConnectorQualificationRequest, "connector" | "herdr">): asserts evidence is QualifiedDarwinConnector {
  if (evidence.status === "qualified") return;
  const { reason, subject } = evidence;
  const domainLabel = /^(?:system|(?:gui|user)\/\d+)\/([A-Za-z0-9_.-]+)$/u.exec(subject)?.[1];
  const directLabel = [jobs.connector.label, jobs.herdr.label].find(label => label === subject);
  const failedLabel = reason === "socket-unqualified" ? jobs.herdr.label : evidence.jobLabel ?? domainLabel ?? directLabel;
  const job = failedLabel !== undefined && /^[A-Za-z0-9_.-]+$/u.test(failedLabel) ? failedLabel : "the legacy connector";
  throw Error(`Cannot qualify ${job}: ${reason}.`);
}

async function textAt(path: string): Promise<string | undefined> {
  const file = await readFileIdentity(path);
  const text = file === undefined ? undefined : decodeConfigBytes(file.text);
  need(file === undefined || text !== undefined, "Invalid handoff file encoding.");
  return text;
}

async function readLegacyCredential(path: string) {
  try {
    const file = await readFileIdentity(path);
    need(file !== undefined && ((await lstat(path)).mode & 0o077) === 0, "Legacy credential is not private.");
    return parseMachineCredential(JSON.parse(file.text.toString("utf8")));
  } catch { throw Error("Cannot read the legacy credential."); }
}

async function privateLock<Value>(path: string, command: string, work: (lock: RunLock) => Promise<Value>): Promise<Value> {
  const attempt = await tryTakeRunLock(path, command);
  need(attempt.kind === "held", "Cannot lock connector handoff.");
  try { await protectInstallLock(path); return await work(attempt.lock); }
  finally { attempt.lock.release(); }
}

/** Both paths check the move before writing, while holding the locks the move checks. */
export async function underHandoffLocks<Value>(environment: ConfigEnvironment, installLockPath: string, work: () => Promise<Value>): Promise<Value> {
  return privateLock(resolveSetupLockPath(environment), "connector handoff", () => {
    const command = existsSync(memberHandoffPath(environment)) ? "connector handoff recovery" : "connector handoff";
    return privateLock(installLockPath, command, async (lock) => {
      const moving = await installMoveRefusal(environment, lock, installLockPath);
      if (moving !== undefined) throw new Error(moving);
      return work();
    });
  });
}

type Paths = ReturnType<typeof resolveMemberInstallPaths>;
type Saved = { evidence: QualifiedDarwinConnector; stateRoot: string; copy: string; priorOwnerId?: string;
  route: { source: string; uplink: string; hostNodeId: string; nodeId: string; canonicalCorpusNodeId?: string } };
function managedPaths(paths: Paths, environment: ConfigEnvironment, saved: Saved) {
  const agents = dirname(saved.evidence.connector.plistPath);
  return [saved.copy, paths.configPath, fleetModeRecordPath(saved.stateRoot), paths.credentialPath,
    join(agents, label + ".plist"), paths.recordPath, resolveSetupAnswersPath(environment)];
}

function validateSaved(saved: Saved, paths: Paths, qualification: DarwinConnectorQualificationRequest): void {
  const evidence = saved?.evidence;
  need(evidence?.status === "qualified" && evidence.uid === process.getuid?.() && evidence.domain === `gui/${evidence.uid}`
    && evidence.configPath === paths.configPath, "Handoff qualification changed.");
  need(evidence.connector.label === qualification.connector.label && evidence.herdr.label === qualification.herdr.label
    && new Set([label, herdrLabel, evidence.connector.label, evidence.herdr.label]).size === 4, "Handoff jobs changed.");
  for (const job of [evidence.connector, evidence.herdr]) {
    need(/^[\w.-]+$/u.test(job.label) && Number.isSafeInteger(job.pid) && job.pid > 0
      && /^darwin:\d+:\d+$/u.test(job.birth) && isAbsolute(job.plistPath)
      && job.plistPath === join(dirname(evidence.connector.plistPath), job.label + ".plist"), "Invalid handoff job.");
  }
  need(typeof saved.stateRoot === "string" && contained(paths.cairnState, saved.stateRoot), "Invalid connector state path.");
  need(typeof saved.copy === "string" && saved.copy.startsWith(paths.configPath + ".") && dirname(saved.copy) === dirname(paths.configPath)
    && memberConfigCopyPattern(paths.configPath).test(basename(saved.copy)), "Invalid handoff copy path.");
  need(saved.route && isAbsolute(saved.route.source) && saved.route.source !== paths.credentialPath, "Invalid legacy route.");
}

const printed = (print: Request["print"], signal: AbortSignal | undefined) =>
  ({ elapsed: true, signal, progress: { isTerminal: false, write: (text: string) => print(text.trimEnd()) } });

function connectorServices(saved: Saved, nodeId: string, manager: ReturnType<typeof createLaunchdServiceManager>,
  print: Request["print"], signal: AbortSignal | undefined, definitionDigest?: string) {
  const progress = printed(print, signal);
  return handoffLaunchd(saved.evidence, label, manager, async () => {
    const owner = await readCurrentProcessRecord(saved.stateRoot, nodeId);
    return owner?.ownerId === saved.priorOwnerId || owner?.pid === saved.evidence.connector.pid ? undefined : owner;
  }, progress, definitionDigest, async () => {
    const { route } = saved;
    const credential = await readLegacyCredential(route.source);
    await waitForHandoff(async signal => {
      const reply = await probeMemberQualification(route.uplink, credential, undefined, signal).catch(() => undefined);
      return reply !== undefined && reply.nodeId === route.nodeId && reply.hostNodeId === route.hostNodeId
        && reply.canonicalCorpusNodeId === route.canonicalCorpusNodeId && reply.controlLegId !== null;
    }, "Confirming the legacy host route", "Legacy host route unconfirmed.", { ...progress, signal: undefined });
  });
}

export async function runMemberHandoff(request: Request): Promise<"committed" | "committed with drift" | "recovered"> {
  need(process.platform === "darwin" && (request.platform ?? process.platform) === "darwin", "Connector handoff requires macOS.");
  const answers = parseSetupAnswers(request.answers);
  need(answers.role === "member", "Connector handoff requires a member.");
  const paths = resolveMemberInstallPaths(request.environment, answers.nodeId);
  const problems: string[] = [];
  await checkMemberPathAncestors(paths.home, dirname(paths.lockPath), problems);
  need(problems.length === 0, "Unsafe member paths.");
  const deadline = handoffDeadline(request.clock);
  try {
    return await underHandoffLocks(request.environment, paths.lockPath, () =>
      handoffLocked(request, answers, paths, deadline.signal));
  } finally { deadline.cancel(); }
}

async function handoffLocked(request: Request, answers: Extract<SetupAnswers, { role: "member" }>, paths: Paths, signal: AbortSignal) {
  const problems: string[] = [];
  const journalPath = memberHandoffPath(request.environment);
  const journal = await readMemberHandoffJournal(journalPath);
  if (journal !== undefined) {
    const saved = journal.service as Saved;
    validateSaved(saved, paths, request.qualification);
    need(saved.route.nodeId === answers.nodeId && saved.route.uplink === answers.destination.uplinkUrl
      && saved.route.hostNodeId === answers.destination.hostNodeId, "Legacy route changed.");
    await checkMemberPathAncestors(paths.cairnState, saved.stateRoot, problems);
    need(problems.length === 0, "Unsafe connector state path.");
    const manager = createLaunchdServiceManager({ agentsDirectory: dirname(saved.evidence.connector.plistPath) });
    return applyMemberHandoff(journalPath, { ...connectorServices(saved, answers.nodeId, manager, request.print, undefined),
      files: managedPaths(paths, request.environment, saved).map((path, index) => ({ role: ROLES[index]!, path, text: "" })),
      ready: () => Promise.reject(Error("Handoff readiness unavailable during recovery.")),
      confirmManaged: () => Promise.reject(Error("Handoff readiness unavailable during recovery.")) });
  }

  await checkMemberPaths(paths, "darwin", problems);
  need(problems.length === 0, "Unsafe member paths.");
  const repositoryRoot = resolve(request.repositoryRoot);
  need(inspectAgentEnvironment({ repositoryRoot, environment: request.environment, runningNodeVersion: process.versions.node })
    .node.status === "matches", "Use the pinned Node version.");
  const receipt = await loadReceipt(request.environment, "darwin", receiptPath(request.environment, "darwin"));
  need(receipt.path !== undefined && receipt.receipt !== undefined && receipt.problems.length === 0, "Handoff requires a readable install receipt.");
  const prior = await textAt(paths.configPath);
  need(prior !== undefined && request.qualification.configPath === paths.configPath, "Legacy config changed.");
  const { nodeId, destination } = answers;
  const { config, hostExclusion } = await classifyMemberHandoffConfig(prior, request.environment, nodeId, destination.uplinkUrl);
  const connector = config.connector!;
  const source = connector.uplink.credentialPath;
  const originalCredential = await readLegacyCredential(source);
  need(originalCredential.nodeId === nodeId && source !== paths.credentialPath, "Legacy credential changed.");
  const socketUrls = [config.daemon.stateFeedUrl, connector.daemon.clientSocketUrl];
  need(socketUrls.every((url, index) => url.startsWith("unix:") && socketPath(url) === request.qualification.sockets[index]), "Legacy sockets changed.");

  const progress = printed(request.print, signal);
  const qualification = { ...request.qualification, managedLabels: [label, herdrLabel] as const,
    hostPaths: [...request.qualification.hostPaths, ...hostExclusion.hostPaths],
    hostPorts: [...(request.qualification.hostPorts ?? []), ...hostExclusion.hostPorts],
    standalonePublisher: hostExclusion.standalonePublisher };
  const [evidence, host] = await installWait(progress, "Checking connector and host", request.clock ?? admissionClock, async () => {
    const evidence = await qualifyDarwinConnector(qualification);
    requireQualifiedConnector(evidence, qualification);
    // The versioned path is refused by old hosts before credential admission.
    return [evidence, await probeMemberQualification(destination.uplinkUrl, originalCredential, undefined, signal)] as const;
  });
  need(host.nodeId === nodeId && host.hostNodeId === destination.hostNodeId && host.controlLegId !== null && host.readiness === null
    && host.canonicalCorpusNodeId !== nodeId, "Host qualification changed.");
  const stale = staleGatewayProblem(host.modelGateway, readFleetModeRecord(fleetModeRecordPath(connector.paths.stateRoot)));
  need(stale === undefined, stale ?? "");
  const gateway = decideMemberGateway(host.modelGateway, false, nodeId);
  need(gateway.kind === "client" && gateway.gatewayNodeId === destination.modelGatewayMachine, "Host gateway qualification changed.");
  const saved: Saved = { evidence, stateRoot: connector.paths.stateRoot, route: { source, uplink: destination.uplinkUrl, hostNodeId: host.hostNodeId, nodeId,
    ...(host.canonicalCorpusNodeId === undefined ? {} : { canonicalCorpusNodeId: host.canonicalCorpusNodeId }) },
    copy: paths.configPath + "." + new Date().toISOString().replace(/[-:]|\.\d+/gu, "") + "." + randomUUID() + ".member-backup" };
  validateSaved(saved, paths, qualification);
  await checkMemberPathAncestors(paths.cairnState, saved.stateRoot, problems);
  need(problems.length === 0, "Unsafe connector state path.");
  return startQualifiedHandoff(request, answers, paths, saved, signal, {
    prior, config, host, gateway, originalCredential, source, receipt: receipt.path, standalonePublisher: qualification.standalonePublisher });
}

/** Turns the legacy config into the one the managed connector runs; a rerun's planning must arrive at the same text. */
export function adoptedMemberConfig(config: CairnConfigInput, paths: Pick<Paths, "credentialPath" | "cairnState">, repositoryRoot: string, nodeProgram: string,
  gateway: Extract<ReturnType<typeof decideMemberGateway>, { kind: "client" }>, canonicalCorpusNodeId: string | undefined, ports?: GatewayClientPorts): CairnConfigInput {
  const connector = config.connector!;
  delete config.sidecar.fleet;
  connector.supervisor = target;
  connector.uplink.credentialPath = paths.credentialPath;
  connector.corpusMcpHost = { nodePath: nodeProgram, serverPath: join(repositoryRoot, "packages/mcp/dist/server.mjs") };
  connector.modelGateway = memberGatewayBlock(gateway, paths.cairnState, { ...gatewayClientPorts(connector.modelGateway), ...ports })!;
  // Planning writes this default explicitly, so leaving it out would read as changed config on every rerun.
  connector.allowBypass ??= false;
  if (canonicalCorpusNodeId !== undefined) config.corpus = { ...config.corpus, canonicalNodeId: canonicalCorpusNodeId };
  return config;
}

/** The handoff keeps the connector's config, so a later plain setup owns the scheduled review repository and its value never changes the identity. */
export function handoffAnswersIdentity(value: SetupAnswers) {
  return { ...value, gatewayClientPorts: undefined, scheduledReviewRepository: undefined, agents: canonicalAgentKinds(value.agents) };
}
export function handoffSavedAnswers(answers: SetupAnswers): SetupAnswers {
  const saved = { ...answers };
  delete saved.scheduledReviewRepository;
  return saved;
}

type QualifiedPlan = {
  prior: string; config: CairnConfigInput; host: Awaited<ReturnType<typeof probeMemberQualification>>;
  gateway: Extract<ReturnType<typeof decideMemberGateway>, { kind: "client" }>;
  originalCredential: ReturnType<typeof parseMachineCredential>; source: string; receipt: string;
  standalonePublisher: DarwinConnectorQualificationRequest["standalonePublisher"];
};

async function startQualifiedHandoff(request: Request, selected: Extract<SetupAnswers, { role: "member" }>, paths: Paths, saved: Saved, signal: AbortSignal, plan: QualifiedPlan) {
  const { config, host, gateway, originalCredential } = plan;
  const destinations = managedPaths(paths, request.environment, saved);
  const previousAnswers = await textAt(destinations[6]!);
  const previous = previousAnswers === undefined ? undefined : parseSetupAnswers(JSON.parse(previousAnswers));
  need(previous === undefined || isDeepStrictEqual(handoffAnswersIdentity(previous), handoffAnswersIdentity(selected)), "Setup answers changed.");
  const answers = retainGatewayClientPorts(selected, previous);
  need(answers.role === "member", "Connector handoff requires a member.");
  const repositoryRoot = resolve(request.repositoryRoot);
  const nodeProgram = process.execPath;
  const connector = adoptedMemberConfig(config, paths, repositoryRoot, nodeProgram, gateway, host.canonicalCorpusNodeId, answers.gatewayClientPorts).connector!;
  const manager = createLaunchdServiceManager({ agentsDirectory: dirname(saved.evidence.connector.plistPath) });
  need((await manager.inspect(target)).status === "absent"
    && (await manager.inspect({ kind: "launchd", label: herdrLabel })).status === "absent", "Managed job ownership is ambiguous.");
  const progress = printed(request.print, signal);
  const adopted = await installWait(progress, "Checking managed connector versions", request.clock ?? admissionClock,
    () => prepareAdoptedMemberRecord({ paths, context: { repositoryRoot, nodeProgram }, manager, config,
      answers, evidence: saved.evidence, receiptPath: plan.receipt, sourceCredentialPath: plan.source,
      preservedPaths: [...request.preservedPaths, saved.copy] }));
  signal.throwIfAborted();
  const { definition, record, spec } = adopted;
  const legacy = saved.evidence.connector;
  const mode = keepingRecorded(fleetModeFor(gateway, answers.nodeId), readFleetModeRecord(fleetModeRecordPath(saved.stateRoot)));
  need(definition.path === destinations[4], "Managed definition path changed.");
  const previousMode = await textAt(destinations[2]!);
  const texts = [plan.prior, renderMemberConfig(config, plan.prior, paths.configPath), json(mode), json(originalCredential), definition.text, json(record), json(handoffSavedAnswers(adopted.answers))];
  const originals = [undefined, plan.prior, previousMode, undefined, undefined, undefined, previousAnswers];
  const priorOwner = await readCurrentProcessRecord(saved.stateRoot, answers.nodeId);
  if (priorOwner !== undefined) saved.priorOwnerId = priorOwner.ownerId;
  const definitionDigest = digest(definition.text);
  const services = connectorServices(saved, answers.nodeId, manager, request.print, signal, definitionDigest);
  const inspectManaged = async () => {
    const actual = await manager.inspect(target);
    if (actual.status !== "present") return { problem: `launchd job ${actual.status}` } as const;
    if (!actual.loaded || !actual.running) return { problem: "launchd job is not running" } as const;
    if (actual.loadedProgram !== nodeProgram || actual.definitions.length !== 1 || actual.definitions[0]?.path !== definition.path
      || (await readFileIdentity(definition.path))?.identity.digest !== definitionDigest) return { problem: "launchd definition differs" } as const;
    const owner = await readCurrentProcessRecord(saved.stateRoot, answers.nodeId);
    if (owner === undefined) return { problem: "connector owner record is missing" } as const;
    if (owner.pid !== await supervisedServicePid(actual, "launchd") || owner.pid === legacy.pid || owner.entrypoint !== spec.arguments[0]
      || owner.ownerId === priorOwner?.ownerId || await darwinProcessGone(owner.pid)) return { problem: "connector process ownership differs" } as const;
    return { owner } as const;
  };
  let qualified: Awaited<ReturnType<typeof readCurrentProcessRecord>>;
  const poll = (reading: string, ready = false) => {
    request.print(`Managed connector poll: ${reading}.`);
    return ready;
  };
  const verifyManaged = async (signal: AbortSignal) => {
    try {
      if (!await services.legacyGone()) return poll("legacy connector has not stopped");
      const current = await inspectManaged();
      if ("problem" in current) return poll(current.problem);
      const { owner } = current;
      if (qualified !== undefined && !isDeepStrictEqual(owner, qualified)) return poll("qualified connector process changed");
      const reply = await probeMemberQualification(answers.destination.uplinkUrl, originalCredential,
        { launchId: owner.ownerId, incarnation: host.incarnation, previousLegId: host.controlLegId }, signal).catch(() => undefined);
      if (reply === undefined) return poll(signal.aborted ? "host qualification attempt timed out or was cancelled" : "host qualification unavailable");
      if (reply.hostNodeId !== host.hostNodeId || reply.nodeId !== host.nodeId || reply.incarnation !== host.incarnation) return poll("host qualification identity differs");
      if (reply.controlLegId === null || reply.controlLegId === host.controlLegId) return poll("new host connection is missing");
      if (reply.readiness?.kind !== "ready" || reply.readiness.launchId !== owner.ownerId) return poll("host has not confirmed this launch");
      const confirmed = await inspectManaged();
      if ("problem" in confirmed) return poll(confirmed.problem);
      if (!isDeepStrictEqual(owner, confirmed.owner)) return poll("connector process changed during qualification");
      qualified = owner;
      return poll("ready", true);
    } catch (error) {
      poll("could not inspect connector ownership");
      throw error;
    }
  };
  return applyMemberHandoff(memberHandoffPath(request.environment), {
    ...services, service: saved, gatewayProgress: progress,
    gatewayPorts: { ports: gatewayClientPorts(connector.modelGateway), signal, owned: async () => {
      await services.verifyLegacy();
      return [legacy.pid];
    } },
    files: destinations.map((path, index) => ({ role: ROLES[index]!, path, text: texts[index]!, ...(originals[index] === undefined ? {} : { before: originals[index] }) })),
    beforeStop: async () => {
      request.print("Replacing the legacy connector");
      await services.verifyHerdr();
      need(isDeepStrictEqual(await readLegacyCredential(plan.source), originalCredential), "Legacy credential changed.");
      await services.verifyLegacy();
      if (plan.standalonePublisher !== undefined) need(await plan.standalonePublisher.verify(), "Publisher config changed.");
    },
    startManaged: async () => {
      const ca = connector.modelGateway?.claude?.caCertPath;
      if (ca !== undefined) await prepareHandoffCa(paths.cairnState, ca, gateway);
      await mkdir(paths.logDirectory, { recursive: true, mode: 0o700 });
      // The handoff's route wins over a change the legacy connector was still following.
      await rm(fleetGatewayChangePath(fleetModeRecordPath(saved.stateRoot)), { force: true });
      await services.startManaged();
    },
    ready: () => waitForHandoff(verifyManaged, "Waiting for the managed connector", "Managed connector readiness unconfirmed.", progress),
    confirmManaged: async () => {
      need(qualified !== undefined, "Managed connector readiness unconfirmed.");
      await waitForHandoff(verifyManaged, "Confirming the managed connector", "Managed connector changed before publication.", progress);
    },
  });
}
