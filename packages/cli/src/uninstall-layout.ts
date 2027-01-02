import { agyAcpFolder } from "@cairn/host-service";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { LOCAL_SIGN_IN_FILE_NAME, PERSON_CHECK_FILE_NAME, PERSON_CHECK_LATCH_FILE_NAME, isPersonCheckWebLatchFile, PERSON_CHECK_RECOVERY_FILE_NAME, PERSON_CHECK_RECOVERY_LOCK_FILE_NAME, SETUP_PROBE_DIRECTORY, VAULT_DIRECTORIES } from "@cairn/contract";
import { alertStatePath } from "@cairn/connector/yo-adapter";
import { GATEWAY_MOVE_STATE_FILE, GATEWAY_ROLE_SAVED_FILE, HOST_LAN_STATE_DIRECTORY, LEFT_BY_A_RESTORE, UPDATE_NOTICE_FILE_NAME } from "@cairn/contract/host-state-list";
import { INSTALL_RECEIPT_FILE_NAME } from "@cairn/contract/install-receipt";
import { HOST_CUTOVER_SUFFIX, resolveArchitectureStorePath, resolveFleetStateLockPaths, resolveHerdrSigningStateDirectory, resolveMachineReportsPath, resolveProvenBuildsPath, resolveNotificationLockPath, type ConfigEnvironment } from "@cairn/contract/config";
import { HOST_MOVE_FILE_NAME, HOST_MOVE_VIEW_FILE_NAME, HOST_MOVE_YES_FILE_NAME, MOVE_ANSWER_FILE_NAME, MOVE_QUESTION_FILE_NAME } from "@cairn/contract/host-move";
import { GATEWAY_FAULT_FILE_NAME, HOST_FAULT_FILE_NAME, HOST_FAULT_REPORTED_FILE_NAME, HOST_RECORD_FILE_NAME } from "@cairn/contract/host-record";
import { installLockDiagnosticPaths, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { memberConfigCopyPattern } from "./member-config-copy.ts";
import { readOptionalText } from "./optional-text.ts";
import { launcherDigests, launcherHashes, launcherKey, launcherManifestPath } from "./launcher-source.ts";
import { customCorpusScratch, legacyProducerEntries, legacyProducerProofs, legacySyncFolders } from "./uninstall-legacy-corpus.ts";
import { MCP_NAMESPACE, MCP_REGISTRATION_FILE } from "./uninstall-mcp.ts";
import type { AfterExitRemoval } from "./uninstall-after-exit.ts";
import { HELPER_RECORD, INSTALLS_RECORD } from "./uninstall-bootstrap.ts";
import { contains, directoryNames, entryAt, isGitCheckout, plainRealpath, qualifyPath, resolvedPath } from "./uninstall-files.ts";
import { keptLine, refusedPath, type KeptPath, type StateEntry, type StateLayout, type RetainedOwnership } from "./uninstall-state.ts";

export type UninstallEnvironment = ConfigEnvironment & Readonly<{ LOCALAPPDATA?: string; APPDATA?: string; ZDOTDIR?: string; CLAUDE_CONFIG_DIR?: string; CODEX_HOME?: string;
  PATH?: string | undefined; Path?: string | undefined; CAIRN_LAUNCHER?: string; CAIRN_REVIEW_DB?: string; SystemRoot?: string }>;
type Paths = ReturnType<typeof resolveHostInstallPaths>;

// The images the operator sent, which the sidecar keeps in a folder named after its fleet state file.
export const SENT_IMAGES_SUFFIX = ".sent-images";
// The sidecar's run lock, its holder records and SQLite's side files, named after the fleet state file.
function runLockFiles(statePath: string): string[] {
  const { runLockPath } = resolveFleetStateLockPaths(statePath);
  return [...withJournals(runLockPath), ...Object.values(installLockDiagnosticPaths(runLockPath))];
}
// Credentials and keys go first: a record-less rerun refuses while either remains, so a failure later still leaves a rerun that finishes.
// review-runs and review-unsent are not listed: they stay, so a later install still sends a waiting run.
const STATE_TREES = ["credentials", "keys", HOST_LAN_STATE_DIRECTORY, ...VAULT_DIRECTORIES, "setup-cloudflare", "connector", "logs", "install-admission", "model-gateway", "corpus-sync", "backup", "launchers", "services", "corpus", "narrowed-folders", "ask-receipts", "program-runs", `fleet-revocation.json${SENT_IMAGES_SUFFIX}`];
const STATE_FILES = [GATEWAY_ROLE_SAVED_FILE, GATEWAY_MOVE_STATE_FILE, LOCAL_SIGN_IN_FILE_NAME, PERSON_CHECK_FILE_NAME, PERSON_CHECK_LATCH_FILE_NAME, PERSON_CHECK_RECOVERY_FILE_NAME, ...withJournals(PERSON_CHECK_RECOVERY_LOCK_FILE_NAME), "setup-lock.db", ...withJournals("setup-lock.db.admission"),
  ...Object.values(installLockDiagnosticPaths("setup-lock.db.admission")), "setup-parts.json", "deploy-keys.json", "setup-known-hosts.json", "corpus-bootstrap.json", "corpus-bootstrap-known-hosts", ...withJournals("corpus-write-lock.db"),
  "fleet-revocation.json", "fleet-revocation.json.lock", ...runLockFiles("fleet-revocation.json"), "fleet-revocation.json.gateway-instance.json", "fleet-revocation.json.gateway-keys.json",
  resolveArchitectureStorePath("fleet-revocation.json"), resolveMachineReportsPath("fleet-revocation.json"),
  resolveProvenBuildsPath("fleet-revocation.json"),
  HOST_RECORD_FILE_NAME, HOST_FAULT_FILE_NAME, HOST_FAULT_REPORTED_FILE_NAME, GATEWAY_FAULT_FILE_NAME, HOST_MOVE_FILE_NAME, HOST_MOVE_VIEW_FILE_NAME, HOST_MOVE_YES_FILE_NAME,
  MOVE_QUESTION_FILE_NAME, MOVE_ANSWER_FILE_NAME, UPDATE_NOTICE_FILE_NAME];
// The atomic writer's staging name, left only when a write was cut off.
const WRITER_STAGE = /^\.\d+\.[0-9a-f-]{36}\.tmp$/u;
const isCutOffWrite = (name: string, files: readonly string[]) => files.some((file) => name.startsWith(file) && WRITER_STAGE.test(name.slice(file.length)));
const CONFIG_FILES = ["setup-answers.json", "machine-name.json", "dispatch-roster.json", "dispatch-roster.json.lock", "agent-identities.json", "agent-identities.json.lock",
  "models.env", "models.env.installed.json", "models.env.lock", "models.env.lock.break"];
const CONFIG_TREES = ["final-check", "macos-screen-recording", "logs"];
// Whole-name matching keeps a person's models.env.backup outside cleanup.
const REVOCATION_SIDE_FILE = /^fleet-revocation\.json(?:\.next|\.(?:architecture|machine-reports|proven-builds)\.json\.\d+\.[0-9a-f-]{36}\.tmp|(?:\.lock)?\.reclaim|\.lock(?:\.reclaim)?\.(?:claim-[0-9a-f-]{36}|stale-\d+-\d+-[0-9a-f-]{36}))$/u;
const MODELS_SIDE_FILE = /^models\.env(?:\.installed\.json)?(?:\.lock(?:\.break)?)?(?:\.\d+)?\.[0-9a-f-]{36}\.(?:installing|tmp|stale)$/u;

const LEFT_BESIDE = new RegExp(`${LEFT_BY_A_RESTORE}$`, "u");
export const KEPT_PICTURES = /\.changed-\d+\.sent-images$/u;
/** What a host restore left beside these files: it holds the same keys and settings, so it goes with them. */
async function leftBeside(files: readonly string[]): Promise<string[]> {
  const found = await Promise.all([...new Set(files.map((path) => dirname(path)))].map(async (folder) => (await directoryNames(folder)).map((name) => join(folder, name))));
  return found.flat().filter((path) => LEFT_BESIDE.test(path) && files.includes(path.replace(LEFT_BESIDE, "")));
}

/** The vector database, embedding model and cockpit handoffs, which rebuild; also the review history, which does not and stays (`personalData`). */
export function cacheFolder(home: string): string { return join(home, ".cache", "cairn"); }

/** Where the config points writers outside Cairn's folders. */
export type ConfiguredState = Readonly<{ roster?: string | undefined; notifications?: string | undefined; fleetState?: string | undefined; spawnRoot?: string | undefined }>;

const keptByRestore = (path: string): KeptPath => ({ path, reason: "a restore of the host's state kept it", removable: true });

/** The files Cairn writes at configured paths; a configured folder is never planned, only named once it would be empty. */
async function configuredEntries(configured: ConfiguredState, kept: KeptPath[], planned: readonly string[]): Promise<StateEntry[]> {
  const groups: [setting: string, folder: string, files: string[], trees?: string[]][] = [];
  if (configured.roster !== undefined && isAbsolute(configured.roster)) {
    const identities = join(dirname(configured.roster), "agent-identities.json");
    groups.push(["fleet.dispatchRosterPath", dirname(configured.roster), [configured.roster, `${configured.roster}.lock`, identities, `${identities}.lock`]]);
    kept.push(...(await leftBeside([join(dirname(configured.roster), "agent-parent-links.json")])).map(keptByRestore));
  }
  const notifications = configured.notifications;
  if (notifications !== undefined && isAbsolute(notifications)) {
    groups.push(["notifications.stateDirectory", notifications, [...withJournals(join(notifications, "notifications.db")), join(notifications, "notifications.log")]]);
  }
  if (configured.fleetState !== undefined && isAbsolute(configured.fleetState)) {
    const stores = [resolveArchitectureStorePath(configured.fleetState), resolveMachineReportsPath(configured.fleetState), resolveProvenBuildsPath(configured.fleetState)];
    const folder = dirname(configured.fleetState);
    const names = await directoryNames(folder), going = [...planned, ...await leftBeside(stores)];
    const pictures = names.filter((name) => name.startsWith(basename(configured.fleetState!)) && KEPT_PICTURES.test(name)).map((name) => join(folder, name));
    kept.push(...names.filter((name) => name.startsWith(basename(configured.fleetState!)) && /\.changed-\d+(?:-wal|-shm|-journal)?$/u.test(name))
      .map((name) => join(folder, name)).filter((path) => !going.includes(path)).map(keptByRestore));
    const staged = names.filter((name) => isCutOffWrite(name, stores.map((store) => basename(store))));
    groups.push(["sidecar.fleet.statePath", folder, [...stores, ...staged.map((name) => join(folder, name)), ...runLockFiles(configured.fleetState)], [`${configured.fleetState}${SENT_IMAGES_SUFFIX}`, ...pictures]]);
  }
  const entries: StateEntry[] = [];
  for (const [setting, folder, own, trees = []] of groups) {
    try { await qualifyPath(folder, []); } catch { continue; }
    const files = [...own, ...await leftBeside(own)];
    entries.push(...files.map((path) => ({ path, kind: "file" as const })), ...trees.map((path) => ({ path, kind: "tree" as const })));
    const names = await directoryNames(folder);
    if (names.length > 0 && names.every((name) => [...files, ...trees].includes(join(folder, name)))) kept.push({ path: folder, reason: `your config's ${setting}; now empty`, removable: true });
  }
  return entries;
}

export function withJournals(name: string): string[] { return [name, `${name}-wal`, `${name}-shm`, `${name}-journal`]; }

/** The bootstrap's own folders: `tools` (Node, gh, herdr, cloudflared) and the launcher folder. */
export function bootstrapPaths(environment: UninstallEnvironment, platform: NodeJS.Platform, home: string) {
  if (platform === "win32") {
    if (environment.LOCALAPPDATA !== undefined && !isAbsolute(environment.LOCALAPPDATA)) {
      throw new Error("LOCALAPPDATA is empty or not an absolute folder, so the bootstrap tools cannot be found; set it and rerun");
    }
    const root = environment.LOCALAPPDATA === undefined ? undefined : join(environment.LOCALAPPDATA, "Cairn");
    return root === undefined ? undefined : { root, tools: join(root, "tools"), bin: join(root, "bin"), setup: join(root, "setup") };
  }
  const root = join(home, ".local", "share", "cairn");
  return { root, tools: join(root, "tools"), bin: join(home, ".local", "bin"), setup: undefined };
}

/** The launchers still byte-identical to one the bootstrap recorded in `tools`; any other is the person's. */
export async function ownedLaunchers(tools: string, platform: NodeJS.Platform): Promise<string[]> {
  const text = await readOptionalText(launcherManifestPath(tools));
  if (text === undefined) return [];
  let owned: unknown;
  try { owned = JSON.parse(text); } catch { return []; }
  const hashes = launcherHashes(owned);
  const bin = join(dirname(tools), "bin");
  if (platform === "win32" && (await entryAt(bin))?.isDirectory() !== true) return [];
  const candidates = platform === "win32" ? (await directoryNames(bin)).map(name => join(bin, name)) : Object.keys(hashes);
  const launchers: string[] = [];
  for (const path of candidates) {
    const digests = launcherDigests(hashes, platform, path);
    if (!isAbsolute(path) || digests.length === 0 || (await entryAt(path))?.isFile() !== true) continue;
    const bytes = await readFile(path).catch(() => undefined);
    // Only a launcher still byte-identical to one the bootstrap wrote is its own.
    if (bytes !== undefined && digests.includes(createHash("sha256").update(bytes).digest("hex"))) launchers.push(path);
  }
  return launchers;
}

/**
 * What the host's corpus record says, enough for uninstall to tell whose files it keeps; `key` is the host's corpus deploy key.
 * `elsewhere` is another authoring root that holds a checkout while the record's own root does not (CAI-3202).
 */
export type CorpusRecordFacts = Readonly<{ root: string; nodeId: string; remote: string | undefined; key: string; checkoutKept: boolean; elsewhere: string | undefined }>;

/** A regular file, or anything else that is not a folder, is not a checkout (CAI-3198). */
async function isCheckoutDirectory(path: string): Promise<boolean> {
  return (await entryAt(path))?.isDirectory() === true && await isGitCheckout(path);
}

/** The first of `roots` that holds a checkout. */
export async function firstCheckout(roots: readonly string[]): Promise<string | undefined> {
  for (const root of new Set(roots)) if (await isCheckoutDirectory(root)) return root;
  return undefined;
}

/** The record's identity, `"unreadable"` when the file is there but cannot be read or parsed, or nothing when it is absent. */
export async function corpusRecordFacts(paths: Paths, environment: UninstallEnvironment, otherRoots: readonly string[]): Promise<CorpusRecordFacts | "unreadable" | undefined> {
  let record: unknown;
  try {
    const text = await readOptionalText(paths.corpusBootstrapPath);
    if (text === undefined) return undefined;
    record = JSON.parse(text);
  } catch { return "unreadable"; }
  const { root, nodeId, remote } = (typeof record === "object" && record !== null ? record : {}) as Record<string, unknown>;
  if (typeof root !== "string" || !isAbsolute(root) || typeof nodeId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(nodeId)) return "unreadable";
  const checkoutKept = await isCheckoutDirectory(root);
  const elsewhere = checkoutKept ? undefined : await firstCheckout([paths.authoringRoot, ...otherRoots].filter((other) => other !== root));
  return { root, nodeId, remote: typeof remote === "string" ? remote : undefined, key: resolveHostInstallPaths(environment, nodeId).keyPath, checkoutKept, elsewhere };
}

/**
 * What a kept corpus checkout needs for a reinstall to adopt it (CAI-3198): the corpus record, lock and deploy key while
 * the authoring checkout stays, and the snapshot key while the snapshot clone stays (on a member, a hard link of its key).
 */
export async function keptProofs(paths: Paths, record: Awaited<ReturnType<typeof corpusRecordFacts>>, keptCorpusRoots: readonly string[] = []): Promise<KeptPath[]> {
  const candidates: KeptPath[] = [];
  const adopt = (checkout: string, files: readonly string[]) => candidates.push(...files.map((path) => ({ path, reason: `a reinstall needs it to adopt ${checkout}`, removable: true })));
  for (const root of keptCorpusRoots) if (await entryAt(root) !== undefined) {
    // Keeping the corpus keeps its proofs, even when the record cannot be read.
    adopt(root, [paths.corpusBootstrapPath, ...withJournals(join(paths.cairnState, "corpus-write-lock.db")),
      ...withJournals(join(paths.home, ".local", "state", "cairn", "corpus-write-lock.db"))]);
  }
  if (record === "unreadable") {
    if (await isCheckoutDirectory(paths.authoringRoot)) candidates.push({ path: paths.corpusBootstrapPath, reason: `it could not be read, so it is kept beside ${paths.authoringRoot}`, removable: true });
  } else if (record?.checkoutKept === true) {
    const lock = "corpus-write-lock.db";
    adopt(record.root, [paths.corpusBootstrapPath, paths.corpusKnownHostsPath, record.key, `${record.key}.pub`,
      ...withJournals(join(paths.cairnState, lock)), ...withJournals(join(paths.home, ".local", "state", "cairn", lock))]);
  }
  candidates.push(...await legacyProducerProofs(paths));
  const proofs: KeptPath[] = [];
  for (const candidate of candidates) if (!proofs.some((proof) => proof.path === candidate.path) && await entryAt(candidate.path) !== undefined) proofs.push(candidate);
  return proofs;
}

export async function installedConfigFiles(paths: Paths, includePublisher: boolean): Promise<string[]> {
  const files = includePublisher ? [paths.publisherConfigPath, paths.configPath] : [paths.configPath];
  for (const path of upgradeFiles(paths)) if (await entryAt(path) !== undefined) files.push(path);
  return files;
}

const upgradeFiles = ({ configPath }: Paths) => [`${configPath}.pre-upgrade`, configPath + HOST_CUTOVER_SUFFIX];

/** The launcher folder may be a link to one of the person's. Only the folder is resolved, so a launcher replaced by a link is never followed. */
export async function realLauncherPath(path: string): Promise<string> {
  return join(await resolvedPath(dirname(path), plainRealpath), basename(path));
}

async function launcherEntries(tools: string, platform: NodeJS.Platform, kept: KeptPath[]): Promise<StateEntry[]> {
  const entries: StateEntry[] = [];
  for (const path of await ownedLaunchers(tools, platform)) entries.push(...await insideTheirs(await realLauncherPath(path), "file", kept));
  return entries;
}

/** A folder or file of Cairn's inside a folder of the person's, which may be linked elsewhere or kept in Git: then it stays, and only it. */
async function insideTheirs(path: string, kind: StateEntry["kind"], kept: KeptPath[]): Promise<StateEntry[]> {
  try {
    if (await entryAt(path) === undefined) return [];
    await qualifyPath(dirname(path), []);
    return [{ path, kind }];
  } catch (error) {
    kept.push(await refusedPath(path, error));
    return [];
  }
}

/** Every path setup and install write outside the install record, by name; nothing else under these folders is touched. */
export async function stateLayout(paths: Paths, environment: UninstallEnvironment, platform: NodeJS.Platform, protectedRoots: readonly string[],
  runningProgram: string, recordedPaths: readonly string[], producerKeys: boolean, proofs: readonly KeptPath[], configured: ConfiguredState = {}): Promise<StateLayout> {
  const { cairnState, home } = paths;
  const key = (path: string) => launcherKey(platform, path);
  const config = dirname(paths.configPath);
  const bootstrap = bootstrapPaths(environment, platform, home);
  const stateNames = await directoryNames(cairnState);
  const scratch = legacySyncFolders(stateNames);
  const webLatches = (await Promise.all(stateNames.filter(isPersonCheckWebLatchFile).map(async name =>
    (await entryAt(join(cairnState, name)))?.isFile() === true ? name : undefined))).filter(name => name !== undefined);
  const kept: KeptPath[] = [...proofs];
  const corpusScratch = await customCorpusScratch(paths, await corpusRecordFacts(paths, environment, []), kept);
  const configCopies = (await directoryNames(config)).filter((name) => memberConfigCopyPattern(paths.configPath).test(name)
    || isCutOffWrite(name, [basename(paths.configPath), ...upgradeFiles(paths).map(path => basename(path))]) || MODELS_SIDE_FILE.test(name));
  const accountState = join(home, ".local", "state", "cairn");
  const namespaces = (await directoryNames(join(home, ".cm"))).filter((name) => MCP_NAMESPACE.test(name));
  const entries: StateEntry[] = [
    ...[...STATE_TREES, ...scratch, ...stateNames.filter((name) => name.startsWith("fleet-revocation.json") && KEPT_PICTURES.test(name))].map((name) => ({ path: join(cairnState, name), kind: "tree" as const })),
    ...corpusScratch,
    ...[...STATE_FILES, ...webLatches, ...stateNames.filter((name) => REVOCATION_SIDE_FILE.test(name) || isCutOffWrite(name, [GATEWAY_MOVE_STATE_FILE, GATEWAY_ROLE_SAVED_FILE, HOST_MOVE_FILE_NAME, HOST_MOVE_VIEW_FILE_NAME, HOST_MOVE_YES_FILE_NAME, MOVE_QUESTION_FILE_NAME, MOVE_ANSWER_FILE_NAME, LOCAL_SIGN_IN_FILE_NAME, PERSON_CHECK_FILE_NAME, PERSON_CHECK_RECOVERY_FILE_NAME]))].map((name) => ({ path: join(cairnState, name), kind: "file" as const })),
    ...withJournals("corpus-write-lock.db").map((name) => ({ path: join(accountState, name), kind: "file" as const })),
    ...["review-admission", ...(await directoryNames(accountState)).filter((name) => /^\.review-admission-[A-Za-z0-9]{6}$/u.test(name))]
      .map((name) => ({ path: join(accountState, name), kind: "tree" as const })),
    { path: resolveNotificationLockPath(home), kind: "file" },
    { path: alertStatePath(home), kind: "file" },
    ...platform === "darwin" ? [{ path: resolveHerdrSigningStateDirectory(home), kind: "tree" as const }] : [],
    ...[...CONFIG_FILES, ...configCopies].map((name) => ({ path: join(config, name), kind: "file" as const })),
    ...CONFIG_TREES.map((name) => ({ path: join(config, name), kind: "tree" as const })),
    ...legacyProducerEntries(paths, platform, producerKeys),
    { path: join(home, SETUP_PROBE_DIRECTORY), kind: "tree" },
    { path: cacheFolder(home), kind: "tree" },
    ...await insideTheirs(agyAcpFolder(home), "tree", kept),
    { path: join(cairnState, MCP_REGISTRATION_FILE), kind: "file" },
    ...namespaces.map((name) => ({ path: join(home, ".cm", name), kind: "tree" as const })),
    ...recordedPaths.map((path) => ({ path, kind: "tree" as const })),
  ];
  const removed = [paths.configPath, ...upgradeFiles(paths), ...entries.map(({ path }) => path)];
  entries.push(...(await leftBeside(removed.filter((path) => [cairnState, config, dirname(paths.publisherConfigPath)].includes(dirname(path))))).map((path) => ({ path, kind: "file" as const })));
  entries.push(...await configuredEntries(configured, kept, entries.map(({ path }) => path)));
  // Only the check's own folder: the spawn root and everything else in it are the person's.
  if (configured.spawnRoot !== undefined && isAbsolute(configured.spawnRoot)) {
    try {
      const probe = join(await resolvedPath(configured.spawnRoot, plainRealpath), SETUP_PROBE_DIRECTORY);
      if (!entries.some((entry) => key(entry.path) === key(probe))) entries.push(...await insideTheirs(probe, "tree", kept));
    } catch (error) { kept.push(await refusedPath(join(configured.spawnRoot, SETUP_PROBE_DIRECTORY), error)); }
  }
  let afterExit: AfterExitRemoval | undefined;
  // Windows cannot delete the Node this uninstall runs from, nor the launcher script still running it; both go after it exits.
  if (bootstrap !== undefined && platform === "win32" && contains(bootstrap.tools, runningProgram)) {
    kept.push({ path: bootstrap.tools, reason: "this uninstall runs from it; remove it after it exits", removable: true },
      { path: bootstrap.bin, reason: "it holds the running cairn launcher; remove it after it exits", removable: true });
    const tools = await entryAt(bootstrap.tools);
    if (tools?.isDirectory() === true && !tools.isSymbolicLink()) afterExit = { tools: bootstrap.tools, bin: bootstrap.bin, root: bootstrap.root, launchers: await ownedLaunchers(bootstrap.tools, platform) };
  } else if (bootstrap !== undefined) {
    entries.push(...await launcherEntries(bootstrap.tools, platform, kept));
    entries.push({ path: bootstrap.tools, kind: "tree" });
  }
  if (bootstrap?.setup !== undefined) entries.push({ path: bootstrap.setup, kind: "tree" });
  // Removed after the helpers it records are restored, so a failure before then leaves it for the rerun.
  if (bootstrap !== undefined) entries.push(...[HELPER_RECORD, INSTALLS_RECORD].map((name) => ({ path: join(bootstrap.root, name), kind: "file" as const })));
  // Last, because uninstall holds this lock until everything before it is gone.
  entries.push(...withJournals(paths.lockPath).map((path) => ({ path, kind: "file" as const })));
  const folders = [config, dirname(paths.publisherConfigPath), join(home, ".cairn"), join(home, ".cm"), cairnState, accountState, ...bootstrap === undefined ? [] : [bootstrap.root, ...platform === "win32" ? [bootstrap.bin] : []]];
  const keptPaths = new Set(kept.map(({ path }) => key(path)));
  return { platform, entries: entries.filter(({ path }) => !protectedRoots.some((root) => key(root) === key(path)) && !keptPaths.has(key(path))), kept, protectedRoots, afterExit,
    removedLater: bootstrap === undefined ? [] : [join(bootstrap.root, INSTALL_RECEIPT_FILE_NAME)],
    releasedWithLock: Object.values(installLockDiagnosticPaths(paths.lockPath)),
    folders: [...new Set(folders)].map((path) => ({ path })).sort((left, right) => right.path.length - left.path.length) };
}

/** Things uninstall leaves on purpose, each with how to remove it. */
export async function keptNotices(paths: Paths, environment: UninstallEnvironment, platform: NodeJS.Platform, externalHerdr = false, retained?: RetainedOwnership): Promise<string[]> {
  const notices: string[] = [];
  for (const herdr of [paths.herdr, join(paths.home, ".local", "state", "herdr")]) if (await entryAt(herdr) !== undefined) {
    notices.push(keptLine({ path: herdr, reason: "herdr's own folder, which herdr outside Cairn also uses", removable: !externalHerdr && !await retained?.protects(herdr) }, platform));
  }
  const gh = platform === "win32" ? environment.APPDATA === undefined ? undefined : join(environment.APPDATA, "GitHub CLI") : join(paths.home, ".config", "gh");
  if (gh !== undefined && await entryAt(gh) !== undefined) {
    notices.push(keptLine({ path: gh, reason: "GitHub CLI's sign-in, which gh outside Cairn also uses", removable: !await retained?.protects(gh) }, platform));
  }
  return notices;
}
