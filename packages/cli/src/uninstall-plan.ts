import { alertStatePath } from "@cairn/connector/yo-adapter";
import type { UserEnvironment } from "./windows-user-environment.ts";
import { INTERRUPTED_TAKE_OVER } from "./member-install-services.ts";
import { launchdJobDisabled } from "./member-handoff-launchd.ts";
import { memberHandoffLockFiles } from "./member-handoff-guard.ts";
import { standalonePublisherAt } from "./member-handoff-config.ts";
import type { ProgressContext } from "./install-progress.ts";
import type { AdmissionClock, AdmissionProbeInputs, AdmissionResult } from "./admission-probe.ts";
import {
  CORPUS_SYNC_LAUNCHD_PREFIX, CORPUS_SYNC_WINDOWS_PREFIX, LEGACY_CORPUS_SYNC_LAUNCHD_LABEL, LEGACY_SNAPSHOT_PRODUCER_LABEL, SNAPSHOT_PRODUCER_LABEL, resolveCorpusSyncPaths,
  resolveSnapshotProducerPaths, unownedProducers, windowsLauncherPath, planProducerKeyLinks, type ProducerKeyLink,
  planDeletion, readSetupFacts, type DeletionInputs, type DeployKeyDeletion, deployKeyRecordPath,
  readCreatedKeys, keyMaterial, publicKeyMaterial, type GithubCall, type KnownHostsRecord, planKnownHosts,
} from "./uninstall-legacy-corpus.ts";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { BACKUP_GITHUB_SSH_HOST, parseExistingConfig, type CairnConfig, type ConfigEnvironment } from "@cairn/contract/config";
import { expectedHostCompletion, HOST_INSTALL_SERVICE_PREFIX, herdrSocketPaths, hostInstallMode, resolveHostInstallPaths, resolveMemberInstallPaths } from "@cairn/contract/install-config";
import { parseCorpusConfig } from "@cairn/corpus-core/corpus-write-guard";
import { runDarwinLaunchctl, BACKUP_ROLES, checkWindowsTaskTimeLimits, PLANE_SERVICES, parseWindowsTaskName, serviceName, verifyDarwinStandalonePublisher, type DarwinConnectorInspectionOptions, type ServiceManager, type ServiceTarget } from "@cairn/host-service";
import { readOptionalText } from "./host-install-config.ts";
import { isHerdrService, readInstallRecord, writeInstallRecord, type InstallRecord } from "./host-install-record.ts";
import { cleanupHerdrSession, herdrDirectoryOfDefinition } from "./install-herdr-lanes.ts";
import { keptDeployKeyLines, offMachineNotices } from "./uninstall-off-machine.ts";
import { teamClaudeCaPath } from "./model-gateway-install.ts";
import { codexLoginDockers, discoverGateway, GATEWAY_KEY_NOTICE, heldCodexLogins, recordedGateway, type KeptGateway } from "./uninstall-gateway.ts";
import type { ModelGatewayInstallRecord } from "./model-gateway-record.ts";
import { clientKeyPath } from "./fleet-model-gateway.ts";
import { githubOwnerRepositoryKey, parseGithubRepository } from "./backup/git.ts";
import { snapshotKeyMarked } from "./snapshot-key-marker.ts";
import { HELPER_RECORD, bootstrapWork, nameBootstrap, planBootstrap, type BootstrapPlan, type GitGlobalConfig, type UserPath } from "./uninstall-bootstrap.ts";
import { contains, directoryNames, entryAt, isGitCheckout, overlaps, qualifyCache, qualifyFile, qualifyPath, readUninstallConfig } from "./uninstall-files.ts";
import type { TunnelStraySweeper } from "./tunnel-strays.ts";
import { selectServices, serviceTargets, type UninstallService } from "./uninstall-services.ts";
import { bootstrapPaths, corpusRecordFacts, firstCheckout, installedConfigFiles, keptNotices, keptProofs, ownedLaunchers, stateLayout, type CorpusRecordFacts, type UninstallEnvironment } from "./uninstall-layout.ts";
import { launcherKey } from "./launcher-source.ts";
import { configuredPlaces, keptNote, personalData, personalPaths, type PersonalData } from "./uninstall-lost.ts";
import { loginsInside, planState, retainedOwnership, type RetainedOwnership, type KeptPath, type StatePlan } from "./uninstall-state.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import type { AfterExitStart } from "./uninstall-after-exit.ts";
import type { VaultErasure } from "@cairn/sidecar/credential-vault";
import type { ToolRunner } from "./herdr-signing/mac-tools.ts";
import { readHerdrSigning, type HerdrSigningPlan } from "./uninstall-herdr-signing.ts";
import { mcpNotices, mcpSafeState, readMcp, removesMcp, type AgentMcpRemove, type McpPlan } from "./uninstall-mcp.ts";
import { retainedPath, socketPath } from "./member-install-record.ts";
import { isDeepStrictEqual } from "node:util";
import { staying, withoutKept, type Keeping } from "./kept-gateways.ts";
import { MODEL_GATEWAY_CONTAINER_NAMES } from "@cairn/contract/fleet";

export type UninstallContext = ProgressContext & Readonly<{
  clock?: Pick<AdmissionClock, "now" | "schedule"> & Partial<Pick<AdmissionClock, "wait">>;
  environment: UninstallEnvironment; platform: NodeJS.Platform; print: (line: string) => void;
  manager?: ServiceManager; agentsDirectory?: string; discoverWindowsTasks?: typeof checkWindowsTaskTimeLimits;
  /** Only the CLI entry lists the real launchd jobs; tests pass a fake (CAI-3172). */
  discoverLaunchdLabels: (prefix: string | RegExp) => Promise<readonly string[]>; tunnelStrays?: TunnelStraySweeper;
  /** Only the CLI entry and the smokes pass the real Docker adapter; tests pass a fake (CAI-3172). */
  docker: ModelGatewayDockerAdapter; runningProgram?: string;
  /** The adapter for a handed-over gateway's Docker address, when it is not the present one's. */
  gatewayDocker?: (endpoint: string | undefined) => ModelGatewayDockerAdapter;
  /** Only the CLI entry passes the real start of the after-exit removal; without it, the bootstrap folders are named, never removed (CAI-3187). */
  removeAfterExit?: AfterExitStart; runningProcess?: Readonly<{ pid: number; parent: number }>;
  /** Only the CLI entry passes the signed-in gh; without it, deploy keys are named, never deleted (CAI-3202). */
  github?: GithubCall;
  git: GitGlobalConfig; userPath: UserPath;
  /** Only the CLI entry passes the real registry; without it, a User-level value set by install is named, never removed (CAI-5773). */
  userEnvironment?: UserEnvironment;
  /** Only the CLI entry passes the real Keychain; without it, a saved key's entry and folder stay and uninstall fails (CAI-7503). */
  eraseVaultEntries?: (stateDirectory: string) => Promise<VaultErasure>;
  /** Only the CLI entry runs the real agent CLIs; tests pass a fake. Without it, a server setup registered is named, never removed (CAI-3188). */
  agentMcp?: AgentMcpRemove;
  /** Only the CLI entry runs the real security, codesign and plutil; tests pass a fake. Without it, herdr signing and setup's snapshot job are never checked (CAI-3185, CAI-3251). */
  signingTools?: ToolRunner;
  /** Reads which launch jobs are disabled. */
  launchctl?: (args: readonly string[]) => ReturnType<typeof runDarwinLaunchctl>;
  darwinPublisherTool?: DarwinConnectorInspectionOptions["runTool"];
  /** The checkout this CLI runs from, named as kept. */
  sourceCheckout?: string;
  /** The gateways this run leaves running. */
  keeping?: Keeping | undefined;
  /** Without `ask`, agent CLIs are kept unless --remove-agent-clis is passed. */
  ask?: (question: string) => Promise<boolean>;
  removeAgentClis?: boolean;
  /** Windows only: true when another process holds the file open; tests pass a fake (CAI-3724). */
  heldOpen?: (path: string) => Promise<boolean>;
  muxTools?: ToolRunner;
  muxNow?: () => number;
  /** Tests pass a fake; otherwise the real probe asks the host. */
  admission?: (inputs: AdmissionProbeInputs) => Promise<AdmissionResult>;
}>;
export type UninstallPlan = Readonly<{
  receiptOnly?: true;
  paths: ReturnType<typeof resolveHostInstallPaths>; record: InstallRecord;
  recordValid: boolean; nothingToRemove: boolean; services: UninstallService[]; files: string[]; keys: string[];
  cache: string[]; producerKeys: ProducerKeyLink[]; left: string[]; problems: string[];
  cloudflare: readonly string[];
  /** From the config; the stray check runs before any file is removed, so a rerun after a refusal reads it again. */
  tunnelConfig: Pick<CairnConfig, "tunnel"> | undefined;
  /** Named state outside the record; only removed once every recorded artifact is accounted for. */
  state: StatePlan; protectedRoots: readonly string[]; retained?: RetainedOwnership;
  /** With no install record, the services are proven absent and cleanup uses fixed paths or receipt ownership. */
  stateOnly: boolean;
  /** The balancer resources to remove: from the record, or found by name when there is none. */
  gateway: ModelGatewayInstallRecord | undefined;
  keptGateways?: readonly KeptGateway[];
  bootstrap: BootstrapPlan | undefined;
  /** Absent for a CLI-only install, which plans no removal of its own. */
  personal?: PersonalData;
  /** Nothing is left to remove, but named things remain that the user removes by hand. */
  namedOnly: boolean;
  /** Deleted through gh when the plan has no problems; each stands for a line in `left`, which the preview and the fallback replace. */
  deployKeys: readonly DeployKeyDeletion[];
  /** The cairn-corpus entry in each agent CLI, read from its own config file (CAI-3188). */
  mcp: McpPlan;
  /** What cairn sign-herdr left on a Mac: the keychain identity, .pre-sign copies and the Screen Recording grant (CAI-3185). */
  herdrSigning: HerdrSigningPlan;
  /** Setup's known_hosts line, still in the file (CAI-3254). */
  knownHosts?: KnownHostsRecord | undefined;
  retainedGatewayPaths?: readonly string[] | undefined;
  /** The corpus repository the receipt replay lists Cairn keys on (CAI-3268); unset while a kept checkout still uses it. */
  corpusRemote?: string | undefined;
  retainedDeployKeyIds?: readonly number[] | undefined;
  verifyPublisher?: (() => Promise<void>) | undefined;
  /** The owned Herdr's two socket paths, removed only if stale once its service is gone. */
  herdrSockets?: readonly string[] | undefined;
}>;

function parsedConfig(text: string | undefined, path: string, problems: string[]) {
  if (text === undefined) return undefined;
  try { return parseExistingConfig(text, path); }
  catch { problems.push(`invalid config ${path}; node identities are unverified`); return undefined; }
}

type ArtifactInputs = Readonly<{
  environment: ConfigEnvironment; platform: NodeJS.Platform; paths: UninstallPlan["paths"]; config: ReturnType<typeof parsedConfig>;
  publisher: ReturnType<typeof parseCorpusConfig>; record: InstallRecord; configInvalid: boolean; publisherInvalid: boolean;
  standaloneCorpusHome: string | undefined;
  publisherKeyMaterial: string | undefined;
  savedServices: InstallRecord["services"];
  protectedRoots: string[]; keptPaths: string[]; left: string[]; problems: string[];
  retained: RetainedOwnership; personal: PersonalData;
  bootstrap: BootstrapPlan | undefined; logins: readonly string[];
  /** Kept beside a kept corpus checkout for a reinstall to adopt (keptProofs); never removed or named for deletion. */
  proofs: ReadonlyMap<string, KeptPath>;
  corpus: Awaited<ReturnType<typeof corpusRecordFacts>>;
  /** A corpus key a checkout may still use while the record cannot say whose it is; kept, with a problem (CAI-3202). */
  heldKey: string | undefined;
  /** Its remoteUrl is the publisher config's, else the one setup recorded (a member has no publisher config). */
  deletion: DeletionInputs;
}>;

async function capturePublicKey(inputs: ArtifactInputs, nodeId: string, keyPath: string, kept = false): Promise<boolean> {
  const publicText = await readOptionalText(`${keyPath}.pub`);
  const publicKey = publicText?.trim();
  if (publicKey !== undefined && /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: [^\r\n]+)?$/u.test(publicKey)) {
    if (keyMaterial(publicKey) === inputs.publisherKeyMaterial) return true;
    const repository = inputs.deletion.remoteUrl === undefined ? undefined : parseGithubRepository(inputs.deletion.remoteUrl);
    // Setup titles a member's key -snapshot; a hand-run member install prints -corpus.
    const title = inputs.record.member?.nodeId === nodeId ? `cairn-${nodeId}-snapshot or cairn-${nodeId}-corpus` : `cairn-${nodeId}-corpus`;
    // The checkout still needs this key; name its GitHub entry without scheduling deletion.
    if (kept) {
      inputs.left.push(...keptDeployKeyLines(inputs.deletion, nodeId, publicKey, title));
      return true;
    }
    const line = repository === undefined
      ? `GitHub corpus repository could not be determined; delete the key matching ${publicKey} (${title}) in the host's corpus repository Settings > Deploy keys.`
      : `GitHub deploy key to delete manually: ${title} (${publicKey}), repository ${repository.owner}/${repository.name}, https://${BACKUP_GITHUB_SSH_HOST}/${repository.owner}/${repository.name}/settings/keys.`;
    planDeletion(inputs.deletion, publicKey, line);
    inputs.left.push(line);
    return true;
  }
  if (await entryAt(keyPath) !== undefined || publicText !== undefined) {
    inputs.problems.push(`GitHub deploy-key identity unavailable: ${keyPath}.pub; manual reconciliation required.`);
    return false;
  }
  return true;
}

function credentialCreated(inputs: ArtifactInputs, nodeId: string): boolean {
  return nodeId === inputs.config?.daemon.nodeId || nodeId === inputs.record.member?.nodeId
    || inputs.record.admissions?.some((attempt) => attempt.nodeId === nodeId && attempt.createdCredential) === true;
}

function machineRemovals(inputs: ArtifactInputs, material: Pick<UninstallPlan["paths"], "credentialPath" | "keyPath">, retainedService: boolean, identified: boolean, credentialOwned: boolean) {
  const keyPaths = [material.keyPath, `${material.keyPath}.pub`];
  if (retainedService) {
    inputs.keptPaths.push(material.credentialPath, ...keyPaths);
    return { files: [], keys: [] };
  }
  // A credential without creation evidence is not removed with the record's artifacts; the credentials folder goes later, by name.
  if (!credentialOwned) inputs.keptPaths.push(material.credentialPath);
  if (!identified) inputs.keptPaths.push(...keyPaths);
  return { files: credentialOwned ? [material.credentialPath] : [], keys: identified ? [material.keyPath] : [] };
}

/**
 * The corpus key to keep, with the problem that stops the run, when a checkout is at an authoring root the record does not
 * name: the record names another root, or it is missing or unreadable while this host's corpus key is here (CAI-3202).
 */
async function heldCorpusKey(paths: UninstallPlan["paths"], environment: ConfigEnvironment, corpus: ArtifactInputs["corpus"], nodeId: string | undefined, roots: readonly string[]) {
  if (typeof corpus === "object") {
    return corpus.elsewhere === undefined ? undefined
      : { key: corpus.key, problem: `Left ${paths.corpusBootstrapPath}: it names ${corpus.root}, but a checkout is at ${corpus.elsewhere}; ownership is unverified.` };
  }
  if (nodeId === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(nodeId)) return undefined;
  const key = resolveHostInstallPaths(environment, nodeId).keyPath;
  const checkout = await entryAt(key) !== undefined || await entryAt(`${key}.pub`) !== undefined ? await firstCheckout([paths.authoringRoot, ...roots]) : undefined;
  return checkout === undefined ? undefined
    : { key, problem: `Left ${key}: the corpus record ${paths.corpusBootstrapPath} is ${corpus ?? "missing"}, and a checkout is at ${checkout}; ownership is unverified.` };
}

/** The key text of every kept key, which no deletion may match; a kept key whose `.pub` is missing or not a key is a problem, so none is deleted. */
async function keptMaterials(proofs: ReadonlyMap<string, KeptPath>, problems: string[]): Promise<Set<string>> {
  const materials = new Set<string>();
  const publicPaths = [...proofs.keys()].map((path) => path.endsWith(".pub") || !/^(?:cairn-.+-corpus|id_ed25519)$/u.test(basename(path)) ? path : `${path}.pub`);
  for (const path of new Set(publicPaths.filter((candidate) => candidate.endsWith(".pub")))) {
    const text = await readOptionalText(path).catch(() => undefined);
    let material: string | undefined;
    try { material = text === undefined ? undefined : publicKeyMaterial(text); } catch { material = undefined; }
    if (material === undefined) problems.push(`GitHub deploy keys not deleted: ${path} of a kept key cannot be read.`);
    else materials.add(material);
  }
  return materials;
}

async function machineArtifacts(inputs: ArtifactInputs, retainedService: boolean, requireCreationEvidence = true) {
  if (inputs.configInvalid) return { files: [], keys: [] };
  const { config, record, environment } = inputs;
  const identities = new Set([config?.daemon.nodeId, record.member?.nodeId, ...(config?.sidecar.fleet?.machines.map((machine) => machine.nodeId) ?? []), ...(record.admissions?.map((attempt) => attempt.nodeId) ?? [])].filter((node): node is string => node !== undefined));
  const files: string[] = [];
  const keys: string[] = [];
  for (const nodeId of identities) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(nodeId)) throw new Error("unsafe machine identity");
    const material = record.member === undefined ? resolveHostInstallPaths(environment, nodeId) : resolveMemberInstallPaths(environment, nodeId);
    for (const path of [material.credentialPath, material.keyPath, `${material.keyPath}.pub`]) await qualifyFile(path, inputs.protectedRoots);
    // Its GitHub deploy key stays too, so the kept checkout can still fetch; a member's key is its kept clone's hard link.
    const kept = inputs.heldKey === material.keyPath || inputs.proofs.has(material.keyPath)
      || await inputs.retained.protects(material.keyPath) || await inputs.retained.protects(`${material.keyPath}.pub`);
    if (kept) {
      inputs.keptPaths.push(material.keyPath, `${material.keyPath}.pub`);
      if (record.member === undefined) await capturePublicKey(inputs, nodeId, material.keyPath, true);
    }
    const identified = !kept && await capturePublicKey(inputs, nodeId, material.keyPath);
    const removals = machineRemovals(inputs, material, retainedService, identified, !requireCreationEvidence || credentialCreated(inputs, nodeId));
    files.push(...removals.files);
    keys.push(...removals.keys);
  }
  for (const attempt of record.admissions ?? []) if (attempt.credentialPath !== resolveHostInstallPaths(environment, attempt.nodeId).credentialPath) throw new Error("recorded admission credential escapes fixed path");
  return { files, keys };
}

function producerRemedy(location: string, target: { taskName: string } | { label: string; plist: string }): string {
  const label = "taskName" in target ? target.taskName : target.label;
  const command = "taskName" in target ? `schtasks /Change /TN "\\${label}" /DISABLE; schtasks /End /TN "\\${label}"; schtasks /Delete /TN "\\${label}" /F`
    : `launchctl bootout "gui/$(id -u)/${label}"; rm -- '${target.plist.replaceAll("'", "'\\''")}'`;
  return `Left ${location}: producer ${label} remains registered. Run ${command}`;
}

function recordedGateways({ record, config, paths }: ArtifactInputs, context: UninstallContext) {
  if (record.member?.retainedAdmission !== undefined) return { gateway: undefined, keptGateways: [] };
  const block = config?.connector?.modelGateway;
  const presentHost = block?.mode === "gateway" ? block.dockerHost : undefined;
  const recorded = recordedGateway(record, teamClaudeCaPath(paths.cairnState), presentHost, (host) => {
    if (host === presentHost) return context.docker;
    if (context.gatewayDocker === undefined) throw new Error("No Docker adapter for a moved gateway.");
    return context.gatewayDocker(host);
  });
  return { ...recorded, gateway: withoutKept(recorded.gateway, context.keeping) };
}

/** `recordRemovals` are removed first by the recorded plan; listing them lets an emptied Cairn folder go too. */
/** The record's gateway CA path is never planned: install writes it inside `model-gateway`, which the layout covers. */
async function planNamedState(inputs: ArtifactInputs, context: UninstallContext, recordRemovals: readonly string[] = [], producerKeys = false): Promise<StatePlan> {
  const producer = resolveSnapshotProducerPaths(inputs.paths, process.platform);
  // A host record does not prove install made a producer pair it found already present.
  const marked = producerKeys && await snapshotKeyMarked(producer.key);
  const proofs = [...inputs.proofs.values()];
  if (producerKeys && !marked) for (const path of [producer.key, producer.publicKey]) {
    if (!inputs.proofs.has(path) && await entryAt(path) !== undefined) {
      proofs.push({ path, reason: "install found it and did not make it", removable: true });
    }
  }
  const notifications = inputs.config?.notifications;
  const layout = await stateLayout(inputs.paths, context.environment, context.platform, inputs.protectedRoots, context.runningProgram ?? process.execPath,
    recordRemovals, marked, proofs,
    { roster: inputs.config?.fleet.dispatchRosterPath, spawnRoot: inputs.config?.connector?.paths.spawnRoot, fleetState: inputs.config?.sidecar.fleet?.statePath, notifications: notifications?.kind === "configured" ? notifications.config.stateDirectory : undefined });
  const bootstrap = bootstrapPaths(context.environment, context.platform, inputs.paths.home);
  // Keep restoration evidence while unrelated named state is removed.
  const heldHelperRecord = bootstrap !== undefined && (inputs.bootstrap?.unresolvedHelpers.length ?? 0) > 0 ? join(bootstrap.root, HELPER_RECORD) : undefined;
  // A restore's copy of a person's store is named in the "Kept:" list.
  const kept = [...layout.kept.map((entry): KeptPath => inputs.personal.guarded.includes(entry.path) ? { ...entry, listed: true } : entry), ...await keptNote(inputs.personal, layout.entries)];
  const dockers = codexLoginDockers(recordedGateways(inputs, context), context.docker);
  // A kept codex-lb has its own copy of the logins, so these go with the state folder.
  for (const held of !staying(context.keeping, "container", MODEL_GATEWAY_CONTAINER_NAMES.codex) ? await heldCodexLogins(inputs.paths.cairnState, dockers) : []) if (!await inputs.retained.protects(held.path)) kept.push(held);
  for (const path of uninstallLockFiles(inputs)) {
    if (await entryAt(path) !== undefined) kept.push({ path, reason: "shared setup or install lock" });
  }
  const state = await planState({ ...layout, kept, retained: inputs.retained, personal: personalPaths(inputs.personal, kept), entries: layout.entries.filter(({ path }) => path !== heldHelperRecord) });
  await reportProtectedRoots(inputs, state);
  return state;
}

async function reportProtectedRoots(inputs: ArtifactInputs, state: StatePlan): Promise<void> {
  for (const root of inputs.protectedRoots) if (contains(inputs.paths.cairnState, root) && !state.kept.some((kept) => kept.path === root)) {
    const entry = await entryAt(root);
    if (entry === undefined) continue;
    const checkout = entry.isDirectory() && await isGitCheckout(root);
    const retained = await inputs.retained.protects(root);
    state.kept.push({ path: root, reason: checkout ? "Git checkout" : retained ? "existing member data" : "authoring root", removable: !retained });
  }
}

async function qualifyArtifacts(inputs: ArtifactInputs, files: string[], keys: string[], cache: string[]): Promise<void> {
  for (const path of [...files, ...keys.flatMap((key) => [key, `${key}.pub`])]) await qualifyFile(path, inputs.protectedRoots);
  await qualifyCache(cache, inputs.paths.corpusHome, inputs.protectedRoots);
}

function qualifySnapshotRoots(inputs: ArtifactInputs, snapshotRoots: readonly string[], removalPaths: readonly string[]): void {
  for (const root of new Set(snapshotRoots)) if (root !== inputs.paths.corpusHome) {
    if (removalPaths.some((path) => overlaps(root, path))) throw new Error(`snapshot root overlaps planned removal path: ${root}`);
    if (root === inputs.standaloneCorpusHome) continue;
    inputs.left.push(`Left ${root}: custom snapshot root ownership is unverified.`);
    inputs.problems.push("custom snapshot root retained");
    inputs.keptPaths.push(root);
  }
}

/** A login inside a Cairn folder stops uninstall before any change: once config or the record is gone, no rerun could tell it from Cairn's state. */
async function refuseLoginsInside(paths: ReturnType<typeof resolveHostInstallPaths>, logins: readonly string[], folders: readonly string[]): Promise<void> {
  const inside = await loginsInside(logins, [paths.cairnState, dirname(paths.configPath), join(paths.home, ".cairn"), join(paths.home, ".local", "state", "cairn"), ...folders]);
  if (inside.length > 0) throw new Error(`agent login inside a Cairn folder: ${inside.join(", ")}; move it out, then rerun`);
}

/** The sign-in ask the yo adapter may still have open; uninstall removes its state, so the ID is named first. */
async function openSignInAsk(home: string): Promise<string[]> {
  const path = alertStatePath(home);
  let id: unknown;
  try {
    const text = await readOptionalText(path);
    if (text === undefined) return [];
    ({ id } = JSON.parse(text) as { id?: unknown });
  } catch (error) {
    return [`Could not read the yo adapter's sign-in ask from ${path}: ${error instanceof Error ? error.name : "unknown error"}.`];
  }
  return typeof id === "string" && /^[0-9a-f-]{36}$/u.test(id)
    ? [`A yo sign-in ask may still be open. Withdraw it with: cairn ask withdraw ${id}`] : [];
}

/** Folders install narrowed that this uninstall keeps; it cannot restore their earlier rules (CAI-3254). */
async function nameNarrowedFolders(records: string, state: StatePlan, left: string[]): Promise<void> {
  const folders = new Set<string>();
  for (const name of await directoryNames(records)) {
    let listed: unknown;
    try { listed = (JSON.parse(await readOptionalText(join(records, name)) ?? "{}") as { folders?: unknown }).folders; } catch { listed = undefined; }
    if (!Array.isArray(listed)) { left.push(`Could not read ${join(records, name)}, so the folders install narrowed are not all named.`); continue; }
    for (const folder of listed) if (typeof folder === "string") folders.add(folder);
  }
  for (const folder of folders) if (await entryAt(folder) !== undefined && !state.remove.some((path) => contains(path, folder))) {
    left.push(`Kept ${folder}: install limited its access to this user; uninstall cannot restore the earlier rules.`);
  }
}

async function planOffMachineNotices(inputs: Pick<ArtifactInputs, "paths" | "platform" | "config" | "deletion" | "record" | "proofs" | "standaloneCorpusHome">, recordValid: boolean) {
  const { paths, platform, config, deletion, record, proofs } = inputs;
  // keptProofs builds paths with this process's separators, as the named state does.
  const keptProducer = resolveSnapshotProducerPaths(paths, process.platform);
  const keptSnapshotKey = keptProducer.key;
  const unownedPair = recordValid && record.member === undefined && !proofs.has(keptSnapshotKey)
    && !await snapshotKeyMarked(keptSnapshotKey) && (await entryAt(keptSnapshotKey) !== undefined || await entryAt(keptProducer.publicKey) !== undefined);
  const notices = await offMachineNotices({ cairnState: paths.cairnState, configDirectory: dirname(paths.configPath), platform, config, deletion,
    includeSnapshotKey: inputs.standaloneCorpusHome === undefined && ((recordValid && record.member === undefined && !unownedPair) || proofs.has(keptSnapshotKey)),
    snapshotPublicKey: keptProducer.publicKey, nodeId: deletion.nodeId, keptSnapshotKey: proofs.has(keptSnapshotKey) });
  if (unownedPair) notices.lines.push("Kept GitHub snapshot deploy key: Cairn did not make this pair.");
  return notices;
}

/** The authoring root and agent CLI logins, before config and the producer config add theirs. */
export function loginRoots(environment: UninstallEnvironment, paths: ReturnType<typeof resolveHostInstallPaths>) {
  const movedLogins = [environment.CLAUDE_CONFIG_DIR, environment.CODEX_HOME].filter((path): path is string => path !== undefined && isAbsolute(path));
  return { movedLogins, protectedRoots: [paths.authoringRoot, join(paths.home, ".claude"), join(paths.home, ".codex"), ...movedLogins] };
}

export function transcriptHomes(config: CairnConfig | undefined): string[] {
  const transcript = config?.connector?.transcript;
  return [transcript?.claudeHome, transcript?.codexHome, transcript?.geminiHome].filter((path): path is string => path !== undefined && isAbsolute(path));
}

export function refuseCorpusOverlap(protectedRoots: readonly string[], corpusRoot: string, publisherRoot: string): void {
  if (protectedRoots.some((root) => overlaps(root, corpusRoot) || overlaps(root, publisherRoot))) throw new Error("snapshot root overlaps authoring root or agent CLI login");
}

const retainedOwnershipPath = (state: string) => join(state, "retained-member-ownership.json");

async function readRetainedMember(state: string): Promise<InstallRecord | undefined> {
  const path = retainedOwnershipPath(state);
  if (await entryAt(path) === undefined) return undefined;
  await qualifyPath(path, []);
  const problems: string[] = [];
  const record = await readInstallRecord(path, problems);
  if (problems.length > 0 || record.member?.retainedAdmission === undefined) throw new Error("Cannot read retained member ownership.");
  return record;
}

/** A take-over drops `externalHerdr` from the record, so a saved one the record lacks is no change. */
function retainedMemberChanged(saved: InstallRecord["member"], member: NonNullable<InstallRecord["member"]>): boolean {
  if (saved === undefined || member.externalHerdr !== undefined) return !isDeepStrictEqual(saved, member);
  const before = { ...saved };
  delete before.externalHerdr;
  return !isDeepStrictEqual(before, member);
}

export async function saveRetainedMember(plan: UninstallPlan): Promise<void> {
  const { member } = plan.record;
  if (member?.retainedAdmission === undefined) throw new Error("Retained member record is missing.");
  const prior = await readRetainedMember(plan.paths.cairnState);
  if (prior !== undefined && retainedMemberChanged(prior.member, member)) throw new Error("Retained member ownership changed.");
  // The plan protects this file by inode, so an unneeded rewrite could hand that inode to a file it must remove.
  if (prior !== undefined && isDeepStrictEqual(prior.retainedGatewayPaths, plan.retainedGatewayPaths)) return;
  await writeInstallRecord(retainedOwnershipPath(plan.paths.cairnState), { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null, member,
    ...(plan.retainedGatewayPaths === undefined ? {} : { retainedGatewayPaths: plan.retainedGatewayPaths }) });
}

function gatewayPaths(config: CairnConfig | undefined, previous: readonly string[]): readonly string[] {
  const gateway = config?.connector?.modelGateway;
  if (gateway === undefined) return previous;
  const paths = [gateway.clientKeyPath, gateway.claude?.caCertPath].filter(path => path !== undefined);
  if (!paths.every(retainedPath)) throw new Error("Invalid retained gateway path.");
  return [...new Set([...previous, ...paths])];
}

async function retainedMemberProtection(record: InstallRecord, paths: UninstallPlan["paths"], platform: NodeJS.Platform, config: CairnConfig | undefined) {
  const prior = await readRetainedMember(paths.cairnState);
  const member = record.member?.retainedAdmission === undefined ? prior?.member : record.member;
  if (member === undefined) return { adopted: false, external: undefined, retainedServiceLabels: [], retainedRoots: [] };
  if (prior !== undefined && retainedMemberChanged(prior.member, member)) throw new Error("Retained member ownership changed.");
  if (platform !== "darwin") throw new Error("Adopted member ownership requires macOS.");
  const { retainedAdmission: retained, externalHerdr: external } = member;
  const retainedServiceLabels = [retained!.legacyConnector.label, ...(external === undefined ? [] : [external.label])];
  if (retainedServiceLabels.some(label => Object.hasOwn(record.services, label)
    || record.corpusSyncService !== undefined && label === serviceName(record.corpusSyncService.target))) throw new Error("Retained job ownership is ambiguous.");
  const retainedGatewayPaths = gatewayPaths(config, prior?.retainedGatewayPaths ?? []);
  const retainedRoots = [retained!.sourceCredentialPath, retained!.legacyConnector.plistPath, ...retained!.preservedPaths,
    join(paths.cairnState, "model-gateway"), ...retainedGatewayPaths,
    ...(external === undefined ? [] : [external.plistPath, external.programPath, ...external.sockets.map(socket => socketPath(socket.url)!)])];
  const producer = resolveSnapshotProducerPaths(paths, platform);
  if (retainedServiceLabels.includes(SNAPSHOT_PRODUCER_LABEL)) retainedRoots.push(producer.savedPlist);
  if (retainedServiceLabels.includes(LEGACY_SNAPSHOT_PRODUCER_LABEL)) retainedRoots.push(producer.legacySavedPlist);
  retainedRoots.push(retainedOwnershipPath(paths.cairnState));
  return { adopted: true, external, retainedServiceLabels, retainedRoots, retainedGatewayPaths };
}

function uninstallLockFiles(context: Pick<UninstallContext, "platform" | "environment">): string[] {
  return context.platform === "darwin" ? memberHandoffLockFiles(context.environment) : [];
}

export function planReceiptOnlyUninstall(context: UninstallContext): UninstallPlan {
  const paths = resolveHostInstallPaths(context.environment, "");
  const { protectedRoots } = loginRoots(context.environment, paths);
  return {
    receiptOnly: true, paths, record: { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null }, recordValid: false,
    nothingToRemove: false, services: [], files: [], keys: [], cache: [], producerKeys: [], left: [], problems: [], cloudflare: [],
    tunnelConfig: undefined, state: { remove: [], kept: [], folders: [] }, protectedRoots: [...protectedRoots, paths.configPath, paths.cairnState],
    stateOnly: true, gateway: undefined, bootstrap: undefined, namedOnly: false, deployKeys: [],
    mcp: { readings: [], remove: undefined, unconfirmed: [] }, herdrSigning: { rollbacks: [], notices: [], unconfirmed: [] },
  };
}

/** Only a take-over disables the old job, and uninstall would remove the command that enables it again. */
async function refuseInterruptedTakeOver(context: UninstallContext, external: Awaited<ReturnType<typeof retainedMemberProtection>>["external"]): Promise<void> {
  if (external === undefined) return;
  const run = context.launchctl ?? runDarwinLaunchctl;
  if (await launchdJobDisabled(run, `gui/${String(process.getuid!())}`, external.label, "Old")) throw new Error(INTERRUPTED_TAKE_OVER);
}

async function standalonePublisherForUninstall(context: UninstallContext, paths: UninstallPlan["paths"], agents: string, record: InstallRecord,
  adopted: boolean, parsedPublisher: ReturnType<typeof parseCorpusConfig>) {
  if (context.platform !== "darwin" || !adopted || !parsedPublisher?.remoteUrl?.trim()) return undefined;
  if (Object.hasOwn(record.services, LEGACY_SNAPSHOT_PRODUCER_LABEL)
    || record.corpusSyncService !== undefined && serviceName(record.corpusSyncService.target) === LEGACY_SNAPSHOT_PRODUCER_LABEL) {
    throw new Error("Standalone publisher ownership conflicts with the install record");
  }
  const publisher = await standalonePublisherAt(paths.publisherConfigPath, paths.home);
  const ownership = publisher === undefined ? undefined : await verifyDarwinStandalonePublisher(publisher, agents, context.darwinPublisherTool);
  if (publisher === undefined || ownership === undefined) {
    throw new Error("Cannot verify standalone publisher ownership");
  }
  return { config: publisher.config, paths: ownership.paths, async verify() {
    const current = await verifyDarwinStandalonePublisher(publisher, agents, context.darwinPublisherTool);
    if (!isDeepStrictEqual(current?.paths, ownership.paths)) throw new Error("Standalone publisher changed during uninstall");
  } };
}

async function publisherArtifacts(context: UninstallContext, paths: UninstallPlan["paths"], agents: string, record: InstallRecord,
  recordMissing: boolean, parsedPublisher: ReturnType<typeof parseCorpusConfig>, retainedMember: Awaited<ReturnType<typeof retainedMemberProtection>>) {
  const { retainedServiceLabels, retainedRoots } = retainedMember;
  const adopted = retainedMember.adopted && (recordMissing || record.member !== undefined);
  const standalone = await standalonePublisherForUninstall(context, paths, agents, record, adopted, parsedPublisher);
  const producer = resolveSnapshotProducerPaths(paths, context.platform);
  const publisher = standalone === undefined ? parsedPublisher : null;
  const key = standalone === undefined ? undefined : await readUninstallConfig(producer.publicKey, []);
  const retained = standalone === undefined ? await retainedOwnership(retainedRoots, retainedServiceLabels)
    : await retainedOwnership([...retainedRoots, producer.directory, producer.key, producer.publicKey,
      join(agents, LEGACY_SNAPSHOT_PRODUCER_LABEL + ".plist"), standalone.config.corpusHome, ...standalone.paths],
      [...retainedServiceLabels, LEGACY_SNAPSHOT_PRODUCER_LABEL]);
  return { publisher, retained, producer, standaloneCorpusHome: standalone?.config.corpusHome,
    publisherKeyMaterial: key === undefined ? undefined : keyMaterial(key),
    authoringRoot: (standalone?.config ?? parsedPublisher)?.canonical.authoringRoot,
    setupPublisherPath: standalone === undefined ? paths.publisherConfigPath : undefined,
    verifyPublisher: standalone === undefined ? undefined : async () => {
      await standalone.verify();
      if (key !== await readUninstallConfig(producer.publicKey, [])) throw new Error("Standalone publisher key changed during uninstall");
    } };
}

// A moved gateway's old machine is a client now, so its key stays listed.
export async function planUninstall(context: UninstallContext, manager: ServiceManager, receiptPaths: readonly string[] = []): Promise<UninstallPlan> {
  const paths = resolveHostInstallPaths(context.environment, "");
  const { movedLogins, protectedRoots } = loginRoots(context.environment, paths);
  for (const path of [paths.recordPath, paths.publisherConfigPath, paths.lockPath]) await qualifyPath(path, protectedRoots);
  for (const path of [paths.publisherConfigPath, paths.tunnelConfigPath]) await qualifyFile(path, protectedRoots);
  const problems: string[] = [];
  const configText = await readUninstallConfig(paths.configPath, protectedRoots);
  const config = parsedConfig(configText, paths.configPath, problems);
  const configInvalid = configText !== undefined && config === undefined;
  const publisherText = await readOptionalText(paths.publisherConfigPath);
  const parsedPublisher = publisherText === undefined ? null : parseCorpusConfig(publisherText);
  const publisherInvalid = publisherText !== undefined && parsedPublisher === null;
  if (publisherInvalid) problems.push(`invalid publisher config ${paths.publisherConfigPath}`);
  const personal = await personalData(context.environment, paths.home, configuredPlaces(configText));
  const transcripts = transcriptHomes(config);
  protectedRoots.push(...transcripts);
  const corpusRoot = config?.paths.corpusRoot ?? paths.corpusHome;
  const recordText = await readOptionalText(paths.recordPath);
  const record = await readInstallRecord(paths.recordPath, problems);
  const recordValid = recordText !== undefined && !problems.some((problem) => problem.startsWith("invalid install record"));
  const retainedMember = await retainedMemberProtection(record, paths, context.platform, config);
  const { external, retainedGatewayPaths } = retainedMember;
  await refuseInterruptedTakeOver(context, external);
  const agents = context.agentsDirectory ?? join(paths.home, "Library", "LaunchAgents");
  const { publisher, retained, producer, standaloneCorpusHome, publisherKeyMaterial, authoringRoot, setupPublisherPath, verifyPublisher } =
    await publisherArtifacts(context, paths, agents, record, recordText === undefined, parsedPublisher, retainedMember);
  if (authoringRoot !== undefined) protectedRoots.push(authoringRoot);
  const publisherRoot = publisher?.corpusHome ?? paths.corpusHome;
  refuseCorpusOverlap(protectedRoots, corpusRoot, publisherRoot);
  protectedRoots.push(...retained.paths);
  protectedRoots.push(...uninstallLockFiles(context));
  if (!recordValid) problems.push(`Install record ${paths.recordPath}: ${recordText === undefined ? "missing" : "invalid"}; service ownership is unverified.`);
  const bootstrap = bootstrapPaths(context.environment, context.platform, paths.home);
  await refuseLoginsInside(paths, [join(paths.home, ".claude"), join(paths.home, ".codex"), ...movedLogins, ...transcripts],
    [corpusRoot, publisherRoot, producer.directory, ...bootstrap === undefined ? [] : [bootstrap.root]]);
  const setup = await readSetupFacts(dirname(paths.configPath), setupPublisherPath);
  const remoteUrl = publisher?.remoteUrl ?? setup.remote;
  const { corpus, proofs, held, deletion, notices } = await corpusInputs(context, paths, [config?.corpus?.authoringRoot, publisher?.canonical.authoringRoot, setup.authoringRoot],
    record, recordText === undefined ? undefined : config?.daemon.nodeId, remoteUrl, problems);
  const { lines: left, cloudflare } = await planOffMachineNotices({ paths, platform: context.platform, config, deletion, record, proofs, standaloneCorpusHome }, recordValid);
  const mcp = await readMcp(context.environment, context.platform, paths.home, context.agentMcp, retained);
  const herdrSigning = await readHerdrSigning(paths.home, dirname(paths.configPath), context.environment.PATH, context.platform,
    external === undefined ? context.signingTools : undefined);
  left.push(...notices, ...await keptNotices(paths, context.environment, context.platform, external !== undefined, retained), ...mcpNotices(mcp), ...herdrSigning.notices);
  const bootstrapPlan = bootstrap === undefined ? undefined : await planBootstrapChanges(context, paths.home, bootstrap, protectedRoots, retained);
  left.push(...bootstrapPlan?.remaining ?? [], ...bootstrapPlan?.named ?? []);
  const knownHosts = await planKnownHosts(paths.cairnState, paths.home, left, retained);
  const keptPaths = [...protectedRoots, paths.recordPath, paths.lockPath];
  const savedServices = { ...record.services };
  if (record.corpusSyncService !== undefined) savedServices[serviceName(record.corpusSyncService.target)] = record.corpusSyncService;
  const logins = [join(paths.home, ".claude"), join(paths.home, ".claude.json"), join(paths.home, ".codex"), ...movedLogins, ...transcripts];
  const inputs: ArtifactInputs = { environment: context.environment, platform: context.platform, paths, config, configInvalid, publisher, publisherInvalid, standaloneCorpusHome, publisherKeyMaterial, record, savedServices, retained, personal,
    protectedRoots, keptPaths, left, problems, bootstrap: bootstrapPlan, logins, proofs, corpus, heldKey: held?.key, deletion };
  gatewayKeyNotice(inputs);
  const targets = await serviceTargets(inputs, agents, join(paths.cairnState, "launchers"));
  const plan = recordValid ? await ownedArtifactPlan(inputs, manager, targets, producer, [corpusRoot, publisherRoot], context)
    : await unverifiedRecordPlan(inputs, targets, producer, agents, recordText === undefined ? "missing" : "invalid", context, manager, receiptPaths);
  await nameKeptCheckoutsAndLogins(inputs, plan.state, context.sourceCheckout);
  // A run that removes this machine's balancers takes its key's listing with them.
  if (plan.gateway !== undefined) left.splice(0, left.length, ...left.filter((line) => line !== GATEWAY_KEY_NOTICE));
  left.push(...await openSignInAsk(paths.home));
  await nameNarrowedFolders(join(paths.cairnState, "narrowed-folders"), plan.state, left);
  const retainedDeployKeyIds = deletion.created.filter(({ key }) => key === publisherKeyMaterial).map(({ id }) => id);
  return { ...withOutsideState({ ...plan, cloudflare }, mcp, herdrSigning, context.platform), protectedRoots: [...plan.protectedRoots, ...personal.guarded], retained, knownHosts, personal, retainedGatewayPaths, retainedDeployKeyIds, verifyPublisher,
    corpusRemote: listedRemote(proofs, deletion.remoteUrl) };
}

/** A kept checkout still uses the corpus repository, so its Cairn keys are not named for deletion (CAI-3202). */
const listedRemote = (proofs: Readonly<{ size: number }>, remoteUrl: string | undefined) => proofs.size > 0 ? undefined : remoteUrl;

/** An agent CLI entry or a .pre-sign copy to change is work on its own; one only named is something left by hand. */
function withOutsideState(plan: Omit<UninstallPlan, "mcp" | "herdrSigning">, mcp: McpPlan, herdrSigning: HerdrSigningPlan, platform: NodeJS.Platform): UninstallPlan {
  const idle = plan.nothingToRemove || plan.namedOnly;
  const removes = removesMcp(mcp) || herdrSigning.rollbacks.length > 0;
  const named = mcpNotices(mcp).length > 0 || herdrSigning.notices.length > 0;
  return { ...plan, mcp, herdrSigning, state: mcpSafeState(plan.state, mcp, platform, plan.paths.cairnState, plan.paths.home),
    nothingToRemove: plan.nothingToRemove && !removes && !named, namedOnly: idle && !removes && (plan.namedOnly || named), stateOnly: plan.stateOnly || (idle && removes) };
}

/** Read before anything is removed: the corpus record, what is kept for its checkout, any held key, and what a deletion may match. */
async function corpusInputs(context: UninstallContext, paths: UninstallPlan["paths"], candidates: readonly (string | undefined)[], record: InstallRecord,
  nodeId: string | undefined, remoteUrl: string | undefined, problems: string[]) {
  const roots = candidates.filter((root): root is string => root !== undefined && isAbsolute(root));
  const corpus = await corpusRecordFacts(paths, context.environment, roots);
  const proofs = new Map((await keptProofs(paths, corpus, [paths.authoringRoot, ...roots])).map((proof) => [proof.path, proof] as const));
  const held = await heldCorpusKey(paths, context.environment, corpus, record.member === undefined ? nodeId : undefined, roots);
  if (held !== undefined) problems.push(held.problem);
  const recordPath = deployKeyRecordPath(paths.cairnState);
  const recorded = await readCreatedKeys(recordPath);
  const created = recorded === "unreadable" ? [] : recorded;
  const deployKeys: DeployKeyDeletion[] = [];
  const materials = context.github === undefined || created.length === 0 ? new Set<string>() : await keptMaterials(proofs, problems);
  const deletion: DeletionInputs = { github: context.github, remoteUrl, nodeId: record.member?.nodeId ?? nodeId, created, keptMaterials: materials, deployKeys };
  const notices = recorded === "unreadable" ? [`Cannot read GitHub deploy key record ${recordPath}.`] : [];
  return { corpus, proofs, held, deletion, notices };
}

/** The bootstrap's and setup's changes outside Cairn's folders, with the agent CLI folders setup puts on PATH. */
function planBootstrapChanges(context: UninstallContext, home: string, bootstrap: NonNullable<ReturnType<typeof bootstrapPaths>>, protectedRoots: readonly string[], retained: RetainedOwnership) {
  const localAppData = context.environment.LOCALAPPDATA;
  const agentFolders = [join(home, ".local", "bin"), ...context.platform === "win32" && localAppData !== undefined ? [join(localAppData, "Programs", "OpenAI", "Codex", "bin")] : []];
  return planBootstrap({ root: bootstrap.root, tools: bootstrap.tools, bin: bootstrap.bin, agentFolders, platform: context.platform,
    profileFolders: [context.environment.ZDOTDIR || home, home], protectedRoots, retained, git: context.git,
    userPath: context.userPath, removeAgentClis: context.removeAgentClis === true });
}

/** Every checkout and agent login uninstall knows of is named as kept; it never removes one anywhere. */
async function nameKeptCheckoutsAndLogins(inputs: ArtifactInputs, state: StatePlan, sourceCheckout: string | undefined): Promise<void> {
  const named = new Set(state.kept.map((kept) => kept.path));
  for (const login of inputs.logins) if (!named.has(login) && await entryAt(login) !== undefined) {
    state.kept.push({ path: login, reason: "agent CLI login" });
    named.add(login);
  }
  const checkouts = [inputs.paths.authoringRoot, ...inputs.publisher === null ? [] : [inputs.publisher.canonical.authoringRoot], ...sourceCheckout === undefined ? [] : [sourceCheckout]];
  for (const checkout of checkouts) if (!named.has(checkout) && await entryAt(checkout) !== undefined && await isGitCheckout(checkout)) {
    state.kept.push({ path: checkout, reason: "Git checkout" });
    named.add(checkout);
  }
  inputs.left.push("Kept all other Git checkouts and agent logins.");
}

async function unverifiedWindowsTasksAbsent(context: UninstallContext, left: string[]): Promise<boolean> {
  let absent = true;
  for (const prefix of [HOST_INSTALL_SERVICE_PREFIX, CORPUS_SYNC_WINDOWS_PREFIX]) {
    const listing = await (context.discoverWindowsTasks ?? checkWindowsTaskTimeLimits)(prefix);
    if (listing.outcome === "no-matching-tasks") continue;
    absent = false;
    const names = listing.outcome === "passed" ? listing.tasks.map((task) => task.name)
      : listing.outcome === "failed" ? listing.offences.map((task) => task.name) : [];
    for (const name of new Set(names)) {
      left.push(`Left service ${name}: ownership is unverified.`);
      const label = parseWindowsTaskName(name);
      if (typeof label === "string" && [SNAPSHOT_PRODUCER_LABEL, LEGACY_SNAPSHOT_PRODUCER_LABEL].includes(label)) {
        left.push(producerRemedy(`service ${label}`, { taskName: label }));
      }
    }
    if (names.length === 0) left.push(`Service discovery ${prefix}: absence is unverified.`);
  }
  return absent;
}

async function unverifiedServicesAbsent(context: UninstallContext, manager: ServiceManager, targets: Map<string, ServiceTarget>, left: string[],
  retained: RetainedOwnership): Promise<boolean> {
  // Inspection proves absence, never ownership, when the install record is missing.
  // A loaded job can outlive its plist.
  const discover = context.discoverLaunchdLabels;
  const listed = context.platform === "darwin"
    ? [...await discover(CORPUS_SYNC_LAUNCHD_PREFIX), ...await discover(LEGACY_CORPUS_SYNC_LAUNCHD_LABEL)].filter(label => !retained.service(label)) : [];
  let absent = (context.platform !== "win32" || await unverifiedWindowsTasksAbsent(context, left)) && listed.length === 0;
  const labels = new Set([...targets.keys(), ...listed, ...(context.platform === "darwin" ? [SNAPSHOT_PRODUCER_LABEL, LEGACY_SNAPSHOT_PRODUCER_LABEL] : []),
    ...["herdr", "connector", "yo-adapter", "front", "role-move", ...PLANE_SERVICES, ...BACKUP_ROLES.map((role) => `backup-${role}`)].map((name) => `${HOST_INSTALL_SERVICE_PREFIX}${name}`)]);
  for (const label of labels) {
    if (retained.service(label)) continue;
    const target: ServiceTarget = context.platform === "win32" ? { kind: "windows-task", taskName: label } : { kind: "launchd", label };
    const actual = await manager.inspect(target);
    if (actual.status === "absent") {
      if (listed.includes(label)) left.push(`Left service ${label}: listed in launchd.`);
      continue;
    }
    absent = false;
    left.push(`Left service ${label}: ${actual.status === "unreadable" ? actual.message : "ownership is unverified"}.`);
  }
  return absent;
}

async function matchingFiles(directory: string, pattern: Pick<RegExp, "test">, protectedRoots: readonly string[]): Promise<string[]> {
  if (protectedRoots.some(root => contains(root, directory))) return [];
  await qualifyPath(directory, protectedRoots.filter(root => !contains(directory, root)));
  return (await directoryNames(directory)).filter((name) => pattern.test(name)).map((name) => join(directory, name))
    .filter(path => !protectedRoots.some(root => overlaps(root, path)));
}

// A corpus sync plist under the current prefix or the older label shape.
const CORPUS_SYNC_PLIST = { test: (name: string) => name.endsWith(".plist")
  && (name.startsWith(CORPUS_SYNC_LAUNCHD_PREFIX) || LEGACY_CORPUS_SYNC_LAUNCHD_LABEL.test(name.slice(0, -".plist".length))) };

/**
 * Without an install record, remove named state and receipt-owned paths after services are checked absent.
 * Keep a producer key without its marker: a member run may have kept a key that was not its own.
 */
async function recordlessCleanup(inputs: ArtifactInputs, context: UninstallContext, producer: ReturnType<typeof resolveSnapshotProducerPaths>, remaining: string[], receiptPaths: readonly string[]) {
  const marked = await snapshotKeyMarked(producer.key);
  const proofs = new Map(inputs.proofs);
  const bootstrap = bootstrapPaths(context.environment, context.platform, inputs.paths.home);
  const launchers = bootstrap === undefined ? [] : await ownedLaunchers(bootstrap.tools, context.platform);
  // Receipt replay must check ownership and type before removing these paths.
  const replayCheck = "checked by receipt replay";
  const owned = new Set(launchers.map(path => launcherKey(context.platform, path)));
  for (const path of receiptPaths) if (!proofs.has(path) && !owned.has(launcherKey(context.platform, path))) proofs.set(path, { path, reason: replayCheck });
  const state = await planNamedState({ ...inputs, config: undefined, proofs }, context, [], marked);
  // The tools and bin folders this run executes from stay kept for the after-exit removal, even when the receipt names them.
  // The replay skips Cairn's own launchers, so one that stays is named here.
  const afterExit = state.afterExit === undefined ? [] : [state.afterExit.tools, state.afterExit.bin];
  state.kept.splice(0, state.kept.length, ...state.kept.filter((kept) => kept.volume !== undefined || !receiptPaths.includes(kept.path) || inputs.proofs.has(kept.path) || owned.has(launcherKey(context.platform, kept.path)) || afterExit.includes(kept.path) && kept.reason !== replayCheck));
  if (!marked && inputs.standaloneCorpusHome === undefined) for (const path of [producer.key, producer.publicKey]) if (!inputs.proofs.has(path) && await entryAt(path) !== undefined) {
    const retained = await inputs.retained.protects(path);
    state.kept.push({ path, reason: retained ? "existing member data" : "nothing shows Cairn made this snapshot deploy key", removable: !retained });
    remaining.push(path);
  }
  inputs.problems.length = 0;
  if (inputs.retained.labels.length > 0) return { state, gateway: undefined };
  const unused: string[] = [];
  // The adapter's own routes include Docker that lives only inside WSL, which no PATH search finds.
  const dockerInstalled = dockerOnPath(context.environment, context.platform) || await context.docker.installed?.() === true;
  const gateway = withoutKept(await discoverGateway(inputs.paths.cairnState, context.docker, inputs.left, inputs.problems, unused, dockerInstalled, context.keeping), context.keeping);
  inputs.left.push(...unused);
  remaining.push(...unused);
  return { state, gateway };
}

/** Whether a docker program is on PATH (or in Docker Desktop's user folder on macOS), so a daemon that does not answer is worth naming. */
function dockerOnPath(environment: UninstallContext["environment"], platform: NodeJS.Platform): boolean {
  const folders = (environment.PATH ?? environment.Path ?? "").split(platform === "win32" ? ";" : ":").filter((folder) => isAbsolute(folder));
  if (platform === "darwin" && environment.HOME !== undefined) folders.push(join(environment.HOME, ".docker", "bin"));
  return folders.some((folder) => existsSync(join(folder, platform === "win32" ? "docker.exe" : "docker")));
}

/** Names the corpus repository's deploy keys from the corpus record or the authoring checkout's remote, or says where to look. */
async function recordlessDeployKeys(inputs: ArtifactInputs, corpus: CorpusRecordFacts | undefined): Promise<void> {
  const node = corpus?.nodeId ?? inputs.config?.daemon.nodeId ?? "<node>";
  const snapshotKey = resolveSnapshotProducerPaths(inputs.paths, process.platform).key;
  // A key kept beside a kept checkout stays on GitHub too, so the checkout can still fetch (CAI-3198).
  const corpusKept = corpus !== undefined && inputs.proofs.has(corpus.key)
    || [...inputs.proofs.keys()].some((path) => /^cairn-.+-corpus$/u.test(basename(path)));
  const names = [...corpusKept ? [] : [`cairn-${node}-corpus`],
    ...inputs.standaloneCorpusHome !== undefined || inputs.proofs.has(snapshotKey) ? [] : [`cairn-${node}-snapshot`]];
  if (names.length === 0) return;
  const keys = `${names.join(" and ")} ${names.length === 1 ? "key" : "keys"}`;
  const text = await readOptionalText(join(inputs.paths.authoringRoot, ".git", "config")).catch(() => undefined);
  const remote = corpus?.remote ?? /\[remote "origin"\][^[]*?^\s*url\s*=\s*(\S+)/mu.exec(text ?? "")?.[1];
  const repository = remote === undefined ? undefined : githubOwnerRepositoryKey(remote);
  inputs.left.push(repository === undefined
    ? `GitHub deploy keys: the corpus repository was not found here; delete this machine's ${keys} in its Settings > Deploy keys.`
    : `GitHub deploy keys to delete manually: this machine's ${keys}, https://${BACKUP_GITHUB_SSH_HOST}/${repository}/settings/keys.`);
}

/** The record names its key as Cairn's; once its checkout is gone, the named state removes it (CAI-3198). */
function recordedCorpus(inputs: ArtifactInputs): { corpus: CorpusRecordFacts | undefined; orphaned: string[] } {
  const corpus = inputs.corpus === "unreadable" ? undefined : inputs.corpus;
  return { corpus, orphaned: corpus === undefined || corpus.checkoutKept || inputs.heldKey !== undefined ? [] : [corpus.key, `${corpus.key}.pub`] };
}

async function discoverUnverifiedArtifacts(inputs: ArtifactInputs, targets: Map<string, ServiceTarget>, agents: string): Promise<string[]> {
  const { paths, platform } = inputs;
  const discovered = [
    ...await matchingFiles(join(paths.cairnState, "credentials"), /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/u, inputs.protectedRoots),
    ...await matchingFiles(join(paths.cairnState, "keys"), /^cairn-[A-Za-z0-9][A-Za-z0-9._-]*-corpus(?:\.pub)?$/u, inputs.protectedRoots),
  ];
  if (platform === "win32") discovered.push(
    ...await matchingFiles(join(paths.cairnState, "launchers"), /^cairn\.[A-Za-z0-9][A-Za-z0-9._-]*\.ps1$/iu, inputs.protectedRoots),
    ...await matchingFiles(join(resolveCorpusSyncPaths(inputs.environment).stateDirectory, "services"), /^cairn-corpus-sync-[A-Za-z0-9._-]+\.ps1$/iu, inputs.protectedRoots),
  );
  else for (const path of await matchingFiles(agents, CORPUS_SYNC_PLIST, inputs.protectedRoots)) {
    const label = path.slice(agents.length + 1, -".plist".length);
    if (inputs.retained.service(label) || await inputs.retained.protects(path)) continue;
    targets.set(label, { kind: "launchd", label });
    discovered.push(path);
  }
  return discovered;
}

async function nameUnverifiedArtifacts(inputs: ArtifactInputs, targets: Map<string, ServiceTarget>, producer: ReturnType<typeof resolveSnapshotProducerPaths>, unverified: readonly string[], status: "missing" | "invalid"): Promise<void> {
  const { platform, left } = inputs;
  if (platform === "win32") left.push(...[...targets.keys()].map((name) => `Left service ${name}: install record ${status}; ownership is unverified.`));
  left.push(...unverified.map((path) => `Left ${path}: install record ${status}; ownership is unverified.`));
  if (platform === "darwin"
    && !await inputs.retained.protects(producer.savedPlist) && await entryAt(producer.savedPlist) !== undefined) left.push(producerRemedy(producer.directory, { label: SNAPSHOT_PRODUCER_LABEL, plist: producer.savedPlist }));
  left.push(...nameBootstrap(inputs.bootstrap));
}

async function unverifiedRecordPlan(inputs: ArtifactInputs, targets: Map<string, ServiceTarget>, producer: ReturnType<typeof resolveSnapshotProducerPaths>, agents: string, status: "missing" | "invalid", context: UninstallContext, manager: ServiceManager, receiptPaths: readonly string[]): Promise<Omit<UninstallPlan, "mcp" | "herdrSigning" | "cloudflare">> {
  const { paths, record, platform, left, problems } = inputs;
  const { corpus, orphaned } = recordedCorpus(inputs);
  const material = status === "missing" ? { files: [], keys: [] } : await machineArtifacts(inputs, false, false);
  const discovered = await discoverUnverifiedArtifacts(inputs, targets, agents);
  const candidates = [paths.configPath, paths.publisherConfigPath, paths.tunnelConfigPath, paths.recordPath,
    ...discovered,
    ...material.files, ...material.keys.flatMap((key) => [key, `${key}.pub`]),
    ...["snapshots", "leases", "current", "current.json", "fetch-status.json"].map((name) => join(paths.corpusHome, name)),
    ...(platform === "darwin" ? [...new Set([...[...targets.keys()].map((name) => join(agents, `${name}.plist`)), producer.savedPlist, producer.legacySavedPlist])] : [])].filter((path) => !inputs.proofs.has(path) && !orphaned.includes(path));
  const protectedPaths = await Promise.all(candidates.map(path => inputs.retained.protects(path)));
  const unverified = candidates.filter((_, index) => !protectedPaths[index]);
  const entries = await Promise.all(unverified.map(path => entryAt(path)));
  const servicesAbsent = await unverifiedServicesAbsent(context, manager, targets, left, inputs.retained);
  const cleanupAllowed = status === "missing" && problems.length === 1 && servicesAbsent;
  // Missing service ownership must not block independent bootstrap cleanup.
  const remainingArtifacts = unverified.filter((_, index) => entries[index] !== undefined);
  const proofs = new Map(inputs.proofs);
  if (cleanupAllowed) for (const path of remainingArtifacts.filter((path) => !receiptPaths.includes(path))) {
    proofs.set(path, { path, reason: "install record missing; ownership is unverified", removable: true });
  }
  const remaining = [...inputs.bootstrap?.remaining ?? []];
  if (cleanupAllowed) remaining.push(...remainingArtifacts.filter((path) => !receiptPaths.includes(path)));
  const { state, gateway } = cleanupAllowed ? await recordlessCleanup({ ...inputs, proofs }, context, producer, remaining, receiptPaths) : { state: { remove: [], kept: [], folders: [] }, gateway: undefined };
  if (!cleanupAllowed) await nameUnverifiedArtifacts(inputs, targets, producer, unverified, status);
  const work = state.remove.length > 0 || gateway !== undefined || bootstrapWork(inputs.bootstrap) || (cleanupAllowed && problems.length > 0);
  if (cleanupAllowed) await recordlessDeployKeys({ ...inputs, proofs }, corpus);
  return { paths, record, recordValid: false, nothingToRemove: cleanupAllowed && !work && remaining.length === 0, services: [], files: [], keys: [], cache: [], producerKeys: [],
    left, problems, tunnelConfig: undefined, state, protectedRoots: inputs.protectedRoots, stateOnly: cleanupAllowed && work, gateway,
    bootstrap: cleanupAllowed ? inputs.bootstrap : undefined, namedOnly: cleanupAllowed && !work && remaining.length > 0, deployKeys: [] };
}

function gatewayKeyNotice(inputs: ArtifactInputs): void {
  if (inputs.retained.labels.length > 0) return;
  const gateway = inputs.config?.connector?.modelGateway;
  const keys = [clientKeyPath(inputs.paths.cairnState), ...(gateway?.mode === "client" ? [gateway.clientKeyPath] : [])];
  if (keys.some((path) => existsSync(path))) inputs.left.push(GATEWAY_KEY_NOTICE);
}

async function ownedArtifactPlan(inputs: ArtifactInputs, manager: ServiceManager, targets: Map<string, ServiceTarget>, producer: ReturnType<typeof resolveSnapshotProducerPaths>, snapshotRoots: readonly string[], context: UninstallContext): Promise<Omit<UninstallPlan, "mcp" | "herdrSigning" | "cloudflare">> {
  const { paths, record, left, problems } = inputs;
  const agents = context.agentsDirectory ?? join(paths.home, "Library", "LaunchAgents");
  const { services, retainedService } = await selectServices(inputs, manager, targets, join(paths.cairnState, "launchers"), agents);
  const { registered: registeredProducers, setupJobs } = await unownedProducers(inputs, manager, producer, context);
  services.push(...setupJobs);
  const producerStopped = registeredProducers.length === 0;
  for (const label of registeredProducers) problems.push(`snapshot producer ${label} remains registered`);
  const includeTunnelConfig = inputs.config === undefined
    || expectedHostCompletion(hostInstallMode(inputs.config)).requiresCloudflareCleanup
    || await entryAt(paths.tunnelConfigPath) !== undefined;
  const files = retainedService || !includeTunnelConfig ? [] : [paths.tunnelConfigPath];
  if (retainedService && includeTunnelConfig) inputs.keptPaths.push(paths.tunnelConfigPath);
  const material = await machineArtifacts(inputs, retainedService);
  files.push(...material.files);
  const keys = removableKeys(inputs, material.keys, producerStopped);
  const producerKeys = record.member === undefined || inputs.standaloneCorpusHome !== undefined ? []
    : await planProducerKeyLinks(inputs.environment, record.member.nodeId, resolveSnapshotProducerPaths(paths, process.platform), keys, inputs.protectedRoots, left);
  const cache = retainedService || !producerStopped || inputs.standaloneCorpusHome !== undefined ? [] : [join(paths.corpusHome, "snapshots"), join(paths.corpusHome, "leases"), ...["current", "current.json", "fetch-status.json"].map((name) => join(paths.corpusHome, name))];
  const servicePaths = services.flatMap(({ target, definitions }) => {
    if (target.kind === "windows-task") {
      const name = parseWindowsTaskName(target.taskName);
      if (typeof name !== "string") throw new Error(name.message);
      return [windowsLauncherPath(inputs, name, join(paths.cairnState, "launchers"), target)];
    }
    // Setup's corpus-snapshot job has no record entry; its loaded definition is the one being removed (CAI-3251).
    const saved = inputs.savedServices[serviceName(target)];
    return (saved === undefined ? definitions : [...(saved.recorded ?? []), ...(saved.pending ?? [])]).map((definition) => definition.path);
  });
  const configs = await installedConfigFiles(paths, inputs.standaloneCorpusHome === undefined);
  qualifySnapshotRoots(inputs, snapshotRoots, [...files, ...producerKeys.map((link) => link.path), ...configs, ...keys.flatMap((key) => [key, `${key}.pub`]), ...cache, ...servicePaths, paths.recordPath]);
  // Preserve discovery inputs until every planned problem is resolved.
  if (problems.length === 0) files.push(...configs);
  else {
    inputs.keptPaths.push(...configs);
    left.push(...configs.map((path) => `Left ${path}: uninstall is incomplete; kept so a later run can find this install.`));
  }
  for (const label of registeredProducers) left.push(producerRemedy(producer.directory, { label, plist: join(context.agentsDirectory ?? join(paths.home, "Library", "LaunchAgents"), `${label}.plist`) }));
  for (const path of cache) {
    const kept = inputs.keptPaths.find((candidate) => contains(path, candidate));
    if (kept !== undefined) throw new Error(`recursive removal contains kept path: ${path} contains ${kept}`);
  }
  await qualifyArtifacts(inputs, files, keys, cache);
  if (inputs.configInvalid) left.push(`Left ${paths.configPath}: config is invalid; node identities are unverified.`);
  if (inputs.publisherInvalid) left.push(`Left ${paths.publisherConfigPath}: publisher config is invalid; snapshot roots are unverified.`);
  if (retainedService) left.push(`Left ${paths.configPath}: retained services may depend on config and machine material.`);
  if (!producerStopped) left.push(`Left ${paths.corpusHome}: producer remains registered; snapshots and leases are retained.`);
  const recordRemovals = [...files, ...producerKeys.map((link) => link.path), ...keys.flatMap((key) => [key, `${key}.pub`]), ...cache, ...servicePaths,
    ...record.member?.retainedAdmission === undefined ? [paths.recordPath] : []];
  const state = problems.length === 0 ? await planNamedState(inputs, context, recordRemovals, record.member === undefined) : { remove: [], kept: [], folders: [] };
  return { paths, record, recordValid: true, nothingToRemove: false, services, files, keys, cache, producerKeys, left, problems, tunnelConfig: inputs.config,
    state, protectedRoots: inputs.protectedRoots, stateOnly: false, ...recordedGateways(inputs, context),
    bootstrap: inputs.bootstrap, namedOnly: false, deployKeys: inputs.deletion.deployKeys, herdrSockets: ownedHerdrSockets(inputs, services) };
}

/** The removed Herdr service's own two sockets, from the definition the guard admitted; config can be edited, so it never names them. */
function ownedHerdrSockets(inputs: ArtifactInputs, services: readonly UninstallService[]): readonly string[] {
  if (inputs.platform === "win32") return [];
  return services.filter(({ target }) => isHerdrService(serviceName(target))).flatMap(({ target, definitions }) => {
    const session = cleanupHerdrSession(definitions, target.kind);
    if (session === undefined || herdrDirectoryOfDefinition(definitions, target.kind) !== inputs.paths.herdr) {
      inputs.left.push(`Left Herdr sockets of ${serviceName(target)}: its definition does not name this install's Herdr session.`);
      return [];
    }
    const sockets = herdrSocketPaths(inputs.paths.herdr, session.name);
    return [sockets.stateFeed, sockets.client];
  });
}


function removableKeys(inputs: ArtifactInputs, keys: string[], producerStopped: boolean): string[] {
  if (producerStopped || inputs.record.member === undefined) return keys;
  const memberKey = resolveMemberInstallPaths(inputs.environment, inputs.record.member.nodeId).keyPath;
  inputs.keptPaths.push(memberKey, `${memberKey}.pub`);
  return keys.filter((key) => key !== memberKey);
}
