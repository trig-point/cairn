import type { RetainedOwnership } from "./uninstall-state.ts";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { reportUninstallCommandFailure, runUninstallTool } from "./uninstall-command.ts";
import { BACKUP_GITHUB_SSH_HOST, resolveFleetStatePath, type ConfigEnvironment } from "@cairn/contract/config";
import { resolveMemberInstallPaths, SNAPSHOT_PRODUCER_LABEL, type resolveHostInstallPaths } from "@cairn/contract/install-config";
import { createWindowsTaskServiceManager, inspectNativeFile, parseWindowsTaskName, tryTakeRunLock, windowsTaskLauncherPath, withNativeFileHelper, type HostCleanup, type WindowsTaskName, type WindowsTaskServiceOptions, type ServiceDefinition, type ServiceManager, type ServiceTarget } from "@cairn/host-service";
import type { ToolRunner } from "./herdr-signing/mac-tools.ts";
import type { InstallRecord } from "./host-install-record.ts";
import { parseGithubRepository } from "./backup/git.ts";
import { readOptionalText } from "./optional-text.ts";
import { snapshotKeyMarkerPath } from "./snapshot-key-marker.ts";
import { directoryNames, entryAt, isGitCheckout, qualifyFile, qualifyPath } from "./uninstall-files.ts";
import { removeLineInPlace, withoutLastCopy } from "./uninstall-lines.ts";
import type { KeptPath, StateEntry } from "./uninstall-state.ts";

type Paths = ReturnType<typeof resolveHostInstallPaths>;
type WindowsManager = ReturnType<typeof createWindowsTaskServiceManager>;
export type UninstallService = Readonly<{ target: ServiceTarget; definitions: readonly ServiceDefinition[] }>;
export type GithubCall = (argumentsList: readonly string[], signal?: AbortSignal) => Promise<{ exitCode: number; stdout: string; stderr?: string }>;
export { SNAPSHOT_PRODUCER_LABEL };
export const LEGACY_SNAPSHOT_PRODUCER_LABEL = "com.aidb.corpus.install";
export const CORPUS_SYNC_LAUNCHD_PREFIX = "cairn.corpus-sync.";
export const LEGACY_CORPUS_SYNC_LAUNCHD_LABEL = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\.cairn-corpus-sync\.([A-Za-z0-9][A-Za-z0-9._-]*)$/u;
export const CORPUS_SYNC_WINDOWS_PREFIX = "cairn-corpus-sync-";

/** The only recorded Windows tasks that may be missing from Task Scheduler: the retired snapshot producer and corpus sync tasks. */
export function retiredTaskMayBeAbsent(taskName: string): boolean {
  const lower = taskName.toLowerCase();
  return lower === SNAPSHOT_PRODUCER_LABEL.toLowerCase() || lower.startsWith(CORPUS_SYNC_WINDOWS_PREFIX.toLowerCase());
}

export function isRetiredCorpusSyncTarget(target: ServiceTarget, platform: NodeJS.Platform): boolean {
  if (target.kind === "launchd" && platform === "darwin") {
    return target.label.startsWith(CORPUS_SYNC_LAUNCHD_PREFIX) || LEGACY_CORPUS_SYNC_LAUNCHD_LABEL.test(target.label);
  }
  return target.kind === "windows-task" && platform === "win32" && target.taskName.toLowerCase().startsWith(CORPUS_SYNC_WINDOWS_PREFIX);
}

export function printHostCleanup(cleanup: HostCleanup | undefined, print: (line: string) => void): void {
  for (const path of cleanup?.removed ?? []) print(`Removed task host ${path}.`);
  for (const { path, reason } of cleanup?.kept ?? []) print(`Left ${path}: ${reason}.`);
  if (cleanup?.unfinished !== undefined) print(`Task host cleanup stopped: ${cleanup.unfinished}.`);
}

export function resolveCorpusSyncPaths(environment: ConfigEnvironment = process.env) {
  const stateDirectory = join(dirname(resolveFleetStatePath(undefined, environment)), "corpus-sync");
  return {
    stateDirectory, jobPath: join(stateDirectory, "job.json"), statusPath: join(stateDirectory, "status.json"),
    runLockPath: join(stateDirectory, "run-lock.db"), supervisorGuardPath: join(stateDirectory, "supervisor-guard.db"),
    attemptPath: join(stateDirectory, "attempt.json"), transitionPath: join(stateDirectory, "transition.json"),
    receiptPath: join(stateDirectory, "receipt.json"), knownHostsPath: join(stateDirectory, "known_hosts"),
    episodePath: join(stateDirectory, "episode.json"),
  };
}
export function resolveSnapshotProducerPaths(paths: Pick<ReturnType<typeof resolveHostInstallPaths>, "home" | "publisherConfigPath">, platform: NodeJS.Platform) {
  const path = platform === "win32" ? win32 : posix;
  const directory = path.dirname(paths.publisherConfigPath);
  const bin = path.join(directory, "bin");
  return {
    directory, bin,
    key: path.join(directory, "id_ed25519"),
    publicKey: path.join(directory, "id_ed25519.pub"),
    installer: path.join(bin, "install.mts"),
    savedPlist: path.join(paths.home, "Library", "LaunchAgents", `${SNAPSHOT_PRODUCER_LABEL}.plist`),
    legacySavedPlist: path.join(paths.home, "Library", "LaunchAgents", `${LEGACY_SNAPSHOT_PRODUCER_LABEL}.plist`),
  };
}

/** A public key line's type and base64, the part GitHub compares; everything that matches keys goes through this. */
export function keyMaterial(text: string): string {
  return text.trim().split(/\s+/u).slice(0, 2).join(" ");
}

export function publicKeyMaterial(text: string): string {
  if (text.trim().includes("\n") || text.trim().includes("\r")) throw new Error("Invalid Ed25519 public key.");
  const [kind, data] = text.trim().split(/\s+/u);
  if (kind !== "ssh-ed25519" || data === undefined) throw new Error("Invalid Ed25519 public key.");
  const bytes = Buffer.from(data, "base64");
  if (bytes.length !== 51 || bytes.toString("base64") !== data || bytes.readUInt32BE(0) !== 11
    || bytes.subarray(4, 15).toString() !== kind || bytes.readUInt32BE(15) !== 32) throw new Error("Invalid Ed25519 public key.");
  return `${kind} ${data}`;
}

/** A deploy key this machine's setup added on GitHub. A key setup found already there is never recorded (CAI-3202). */
export type CreatedDeployKey = Readonly<{ repository: string; id: number; title: string; key: string; nodeId: string; role: "host" | "member"; createdAt: string }>;

export function deployKeyRecordPath(cairnState: string): string {
  return join(cairnState, "deploy-keys.json");
}

const publicKey = (key: unknown): boolean => {
  try { return typeof key === "string" && publicKeyMaterial(key) === key; } catch { return false; }
};
const isoTime = (time: unknown): boolean => typeof time === "string" && !Number.isNaN(Date.parse(time)) && new Date(time).toISOString() === time;

/** Only what uninstall may act on: a positive id, one of the node's own titles, an Ed25519 key line, a valid node id and creation time. */
function createdKey(value: unknown): value is CreatedDeployKey {
  const { repository, id, title, key, nodeId, role, createdAt } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  if (typeof nodeId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(nodeId) || (title !== `cairn-${nodeId}-corpus` && title !== `cairn-${nodeId}-snapshot`)) return false;
  return typeof repository === "string" && /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9._-]+$/u.test(repository) && Number.isSafeInteger(id) && (id as number) > 0
    && publicKey(key) && (role === "host" || role === "member") && isoTime(createdAt);
}

/** The recorded keys: none when there is no record, `"unreadable"` when the file is there but is not a list of keys. */
export async function readCreatedKeys(path: string): Promise<CreatedDeployKey[] | "unreadable"> {
  try {
    const text = await readOptionalText(path);
    if (text === undefined) return [];
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) && value.every(createdKey) ? value : "unreadable";
  } catch { return "unreadable"; }
}

/** The known_hosts line setup appended, and whether setup created the file and its folder (CAI-3254). */
export type KnownHostsRecord = Readonly<{ path: string; line: string; createdFile: boolean; createdFolder: boolean }>;

export function knownHostsRecordPath(cairnState: string): string { return join(cairnState, "setup-known-hosts.json"); }

/** The record, `"unreadable"` when the file is there but malformed, or nothing when it is absent. */
export async function readKnownHostsRecord(path: string): Promise<KnownHostsRecord | "unreadable" | undefined> {
  const text = await readOptionalText(path);
  if (text === undefined) return undefined;
  try {
    const { path: file, line, createdFile, createdFolder } = JSON.parse(text) as Record<string, unknown>;
    if (typeof file === "string" && typeof line === "string" && typeof createdFile === "boolean" && typeof createdFolder === "boolean") return { path: file, line, createdFile, createdFolder };
  } catch { /* the malformed result below */ }
  return "unreadable";
}

export function legacyCorpusGithub(remote: string, suppliedCall: GithubCall) {
  const call: GithubCall = (argumentsList, signal) => suppliedCall(argumentsList[0] === "api" ? [...argumentsList, "--hostname", BACKUP_GITHUB_SSH_HOST] : argumentsList, signal);
  const parsed = parseGithubRepository(remote);
  if (parsed === undefined) throw new Error("Invalid corpus repository.");
  const endpoint = `repos/${parsed.owner}/${parsed.name}`;
  const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
  /** Every deploy key on the repository, or nothing when GitHub's reply cannot be read. */
  async function listKeys(signal?: AbortSignal): Promise<{ id: number; title: string; key: string; read_only: boolean }[] | undefined> {
    const result = await call(["api", "--paginate", "--slurp", `${endpoint}/keys?per_page=100`], signal);
    if (result.exitCode !== 0) return undefined;
    const pages: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) return undefined;
    const keys: unknown[] = pages.flat();
    if (!keys.every((key) => object(key) && Number.isSafeInteger(key.id) && typeof key.title === "string" && typeof key.key === "string" && typeof key.read_only === "boolean")) return undefined;
    return keys as { id: number; title: string; key: string; read_only: boolean }[];
  }
  const sameMaterial = (key: { key: string }, material: string) => keyMaterial(key.key) === material;
  /** Deletes the key setup recorded, only while GitHub still lists that id with the same title and text (CAI-3202): `kept` when
   * no DELETE was sent, `gone` when neither the id nor the text is listed, and `unconfirmed` when a DELETE's read-back still lists it. */
  async function deleteKey(id: number, title: string, material: string): Promise<"deleted" | "gone" | "kept" | "unconfirmed"> {
    let before: Awaited<ReturnType<typeof listKeys>>;
    try { before = await listKeys(); } catch { return "kept"; }
    if (before === undefined) return "kept";
    const listed = before.find((key) => key.id === id);
    if (listed === undefined) return before.some((key) => sameMaterial(key, material)) ? "kept" : "gone";
    if (listed.title !== title || !sameMaterial(listed, material)) return "kept";
    await call(["api", "--method", "DELETE", `${endpoint}/keys/${id}`]).catch(() => undefined);
    try {
      const after = await listKeys();
      return after !== undefined && !after.some((key) => key.id === id || sameMaterial(key, material)) ? "deleted" : "unconfirmed";
    } catch { return "unconfirmed"; }
  }
  return { listKeys, deleteKey };
}

/** What setup's loader puts after its Node's folder on the job's PATH (setup-host-snapshot.ts, the corpus-snapshot-schedule check). */
const SETUP_PATH_TAIL = "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export type SetupSnapshotJob = Readonly<{ installer: string; home: string; corpusHome: string }>;

/** True only when the one loaded definition is the plist setup's corpus-snapshot-schedule step renders for this home (CAI-3251).
 * Its Node and interval may differ from this run's, so a later Node or a changed fetch interval still reads as setup's job. */
export async function isSetupSnapshotJob(run: ToolRunner | undefined, definitions: readonly ServiceDefinition[], expected: SetupSnapshotJob): Promise<boolean> {
  if (run === undefined || definitions.length !== 1) return false;
  try {
    const decoded = await run({ program: "/usr/bin/plutil", arguments: ["-convert", "json", "-o", "-", "-"], input: definitions[0]!.text });
    if (decoded.code !== 0) return false;
    const job = JSON.parse(decoded.stdout) as Record<string, unknown>;
    const [node, installer, ...rest] = Array.isArray(job.ProgramArguments) ? job.ProgramArguments as unknown[] : [];
    const interval = job.StartInterval;
    if (typeof node !== "string" || !isAbsolute(node) || basename(node) !== "node" || installer !== expected.installer || rest.length > 0) return false;
    if (typeof interval !== "number" || !Number.isSafeInteger(interval) || interval <= 0) return false;
    return isDeepStrictEqual(job, { Label: SNAPSHOT_PRODUCER_LABEL, ProgramArguments: [node, installer],
      EnvironmentVariables: { PATH: `${dirname(node)}:${SETUP_PATH_TAIL}`, HOME: expected.home }, RunAtLoad: true, StartInterval: interval,
      StandardOutPath: join(expected.corpusHome, "logs", "install.out.log"), StandardErrorPath: join(expected.corpusHome, "logs", "install.err.log") });
  } catch { return false; }
}

/** Setup's known_hosts line when it is still there; a record naming another file or line is named and left alone. */
export async function planKnownHosts(cairnState: string, home: string, left: string[], retained: RetainedOwnership): Promise<KnownHostsRecord | undefined> {
  if (await retained.protects(join(home, ".ssh", "known_hosts"))) return undefined;
  const record = await readKnownHostsRecord(knownHostsRecordPath(cairnState));
  if (record === undefined || record !== "unreadable" && await retained.protects(record.path)) return undefined;
  if (record === "unreadable" || record.path !== join(home, ".ssh", "known_hosts") || !record.line.startsWith(`${BACKUP_GITHUB_SSH_HOST} `) || /[\r\n]/u.test(record.line)) {
    const path = record === "unreadable" ? knownHostsRecordPath(cairnState) : record.path;
    left.push(`Left ${path}: the record of setup's GitHub host line does not match; remove that line by hand.`);
    return undefined;
  }
  const text = await readOptionalText(record.path);
  return text !== undefined && withoutLastCopy(text, record.line) !== undefined ? record : undefined;
}

export function previewKnownHosts(record: KnownHostsRecord | undefined): string[] {
  return record === undefined ? [] : [`Would remove the GitHub host line setup added to ${record.path}.`];
}

/** Rewrites the same file in place, so its owner, mode and Windows access rules stay; the file and folder go only if setup made them and they are empty. */
export async function removeKnownHostsLine(record: KnownHostsRecord | undefined, print: (line: string) => void, retained?: RetainedOwnership): Promise<void> {
  if (record === undefined || await retained?.protects(record.path)) return;
  const remaining = await removeLineInPlace(record.path, record.line);
  if (remaining === undefined) return;
  print(`Removed the GitHub host line setup added to ${record.path}.`);
  if (record.createdFile && remaining.trim() === "") await rm(record.path);
  if (record.createdFolder && !await retained?.protects(dirname(record.path)) && (await readdir(dirname(record.path))).length === 0) await rmdir(dirname(record.path));
}

export type ProducerKeyLink = Readonly<{ path: string; memberPath: string; dev: bigint; ino: bigint }>;

async function keyIdentity(path: string) {
  try { return await lstat(path, { bigint: true }); }
  catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined; throw error; }
}

/** Exact, because Windows file numbers go beyond what a number holds, and two rounded ones can be equal. */
const sameKeyFile = (one: BigIntStats, other: BigIntStats): boolean => one.isFile() && other.isFile() && one.dev === other.dev && one.ino === other.ino;

export async function planProducerKeyLinks(environment: ConfigEnvironment, nodeId: string,
  producer: ReturnType<typeof resolveSnapshotProducerPaths>, keys: readonly string[], protectedRoots: readonly string[], left: string[]): Promise<ProducerKeyLink[]> {
  const member = resolveMemberInstallPaths(environment, nodeId);
  const links: ProducerKeyLink[] = [];
  for (const [memberPath, path] of [[member.keyPath, producer.key], [`${member.keyPath}.pub`, producer.publicKey]] as const) {
    const producerEntry = await keyIdentity(path);
    if (producerEntry === undefined) continue;
    const memberEntry = await keyIdentity(memberPath);
    if (memberEntry === undefined) {
      left.push(`Left ${path}: member deploy key is gone.`);
      continue;
    }
    if (!sameKeyFile(producerEntry, memberEntry)) {
      left.push(`Left ${path}: not this member's deploy key.`);
      continue;
    }
    if (!keys.includes(member.keyPath)) {
      left.push(`Left ${path}: member deploy key is retained.`);
      continue;
    }
    await qualifyFile(path, protectedRoots);
    links.push({ path, memberPath, dev: memberEntry.dev, ino: memberEntry.ino });
  }
  return links;
}

// This non-atomic recheck assumes owner-private directories and the install lock; it does not defend against this user's own rights.
export async function removeProducerKeyLink(link: ProducerKeyLink, print: (line: string) => void): Promise<boolean> {
  const producer = await keyIdentity(link.path);
  if (producer === undefined) { print(`Already absent: ${link.path}.`); return true; }
  const member = await keyIdentity(link.memberPath);
  if (!producer.isFile() || member === undefined || !member.isFile()
    || producer.dev !== link.dev || producer.ino !== link.ino || member.dev !== link.dev || member.ino !== link.ino) {
    print(`Left ${link.path}: deploy key changed.`);
    return false;
  }
  await qualifyFile(link.path, []);
  await unlink(link.path);
  if (await keyIdentity(link.path) !== undefined) throw new Error(`removal unconfirmed ${link.path}`);
  print(`Removed ${link.path}.`);
  return true;
}

/** A recorded key to delete, standing for the plan's `line`; `fallback` names it from the record unless GitHub confirms it deleted or gone. */
export type DeployKeyDeletion = Readonly<{ id: number; title: string; material: string; repository: string; nodeId: string; line: string; fallback: string }>;

/** What the planner checks before it asks for a deletion (CAI-3202). */
export type DeletionInputs = Readonly<{ github: GithubCall | undefined; remoteUrl: string | undefined; nodeId: string | undefined;
  created: readonly CreatedDeployKey[]; keptMaterials: ReadonlySet<string>; deployKeys: DeployKeyDeletion[] }>;

/** Asks to delete a local key only when this node's setup recorded creating a key with its text under one of this node's
 * titles, and no kept checkout uses that text. Every other key, recorded for another node or not recorded, is only named. */
export function planDeletion(inputs: DeletionInputs, publicKey: string, line: string): void {
  const material = keyMaterial(publicKey);
  if (inputs.github === undefined || inputs.nodeId === undefined || inputs.keptMaterials.has(material)) return;
  const titles = [`cairn-${inputs.nodeId}-corpus`, `cairn-${inputs.nodeId}-snapshot`];
  for (const key of inputs.created) if (key.nodeId === inputs.nodeId && titles.includes(key.title) && keyMaterial(key.key) === material) {
    const fallback = `GitHub deploy key to delete manually: ${key.title} (${publicKey}), repository ${key.repository}, https://${BACKUP_GITHUB_SSH_HOST}/${key.repository}/settings/keys.`;
    inputs.deployKeys.push({ id: key.id, title: key.title, material, repository: key.repository, nodeId: key.nodeId, line, fallback });
  }
}

/** Deletes each key through the signed-in gh. A DELETE GitHub does not confirm returns its problem and stops the loop; each key
 * not deleted is then named once, unless another record entry for the same local key was deleted or found gone. */
export async function deleteDeployKeys(keys: readonly DeployKeyDeletion[], github: GithubCall | undefined, print: (line: string) => void): Promise<string[]> {
  const settled = new Set<string>();
  const unnamed: DeployKeyDeletion[] = [];
  let problem: string | undefined;
  for (const [index, key] of keys.entries()) {
    let result: "deleted" | "gone" | "kept" | "unconfirmed" = "kept";
    try { if (github !== undefined) result = await legacyCorpusGithub(`git@${BACKUP_GITHUB_SSH_HOST}:${key.repository}.git`, github).deleteKey(key.id, key.title, key.material); }
    catch { /* The fallback line names the key. */ }
    const named = `deploy key ${key.title} (id ${String(key.id)})`;
    if (result === "deleted" || result === "gone") {
      print(result === "deleted" ? `Deleted GitHub ${named} from ${key.repository}.` : `GitHub ${named} is already gone from ${key.repository}.`);
      settled.add(key.line);
    } else unnamed.push(key);
    if (result === "unconfirmed") {
      problem = `GitHub did not confirm deleting ${named} from ${key.repository}; rerun uninstall.`;
      unnamed.push(...keys.slice(index + 1));
      break;
    }
  }
  for (const fallback of new Set(unnamed.filter((key) => problem !== undefined || !settled.has(key.line)).map((key) => key.fallback))) print(fallback);
  return problem === undefined ? [] : [problem];
}

/** What setup recorded outside the publisher config: the corpus repository from setup-answers.json, else the snapshot
 * producer config's `remoteUrl` (a member's), and a custom authoring root. Anything unreadable counts as not recorded. */
export async function readSetupFacts(configDirectory: string, producerConfigPath?: string): Promise<{ remote?: string; authoringRoot?: string }> {
  const read = async (path: string): Promise<Record<string, unknown>> => {
    try {
      const value: unknown = JSON.parse(await readOptionalText(path) ?? "{}");
      return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
    } catch { return {}; }
  };
  const field = (value: unknown, key: string): unknown => typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
  const answers = await read(join(configDirectory, "setup-answers.json"));
  const named = [field(answers.destination, "corpusRepository"), producerConfigPath === undefined ? undefined : (await read(producerConfigPath)).remoteUrl]
    .find((remote): remote is string => typeof remote === "string" && parseGithubRepository(remote) !== undefined);
  const root = field(answers.corpus, "authoringRoot");
  return { ...named === undefined ? {} : { remote: named }, ...typeof root === "string" ? { authoringRoot: root } : {} };
}

/** The signed-in gh on this machine. Only the CLI entry passes it; tests pass a fake. A failed call returns its exit code. */
export function signedInGithub(environment: NodeJS.ProcessEnv): GithubCall {
  const env: NodeJS.ProcessEnv = { ...environment, GH_HOST: BACKUP_GITHUB_SSH_HOST };
  return async (argumentsList, signal) => {
    try {
      const { exitCode, stdout } = await runUninstallTool("gh", argumentsList, env, { maxOutputBytes: 16 * 1024 * 1024 }, argumentsList[0] === "api" ? "network" : "local", signal);
      return { exitCode, stdout };
    } catch (error) { reportUninstallCommandFailure(error); return { exitCode: 1, stdout: "" }; }
  };
}

export function routeWindowsUninstallServices(saved: InstallRecord["corpusSyncService"], install: WindowsManager, corpus: WindowsManager): WindowsManager {
  const managerFor = (target: ServiceTarget) => {
    const name = target.kind === "windows-task" ? parseWindowsTaskName(target.taskName) : undefined;
    return typeof name === "string" && saved?.target.kind === "windows-task" && target.kind === "windows-task" && target.taskName === saved.target.taskName ? corpus : install;
  };
  return { ...install, inspect: (target) => managerFor(target).inspect(target), stop: (target, expected) => managerFor(target).stop(target, expected),
    remove: (target, expected?: readonly ServiceDefinition[]) => managerFor(target).remove(target, expected) };
}

export function windowsLauncherPath(inputs: { environment: ConfigEnvironment; record: Pick<InstallRecord, "corpusSyncService"> }, name: WindowsTaskName, launchers: string, target: ServiceTarget): string {
  const sync = inputs.record.corpusSyncService;
  const directory = sync?.target.kind === "windows-task" && target.kind === "windows-task" && sync.target.taskName === target.taskName
    ? join(resolveCorpusSyncPaths(inputs.environment).stateDirectory, "services") : launchers;
  return windowsTaskLauncherPath(name, directory, join);
}

/** Producer jobs the record does not hold: setup's own corpus-snapshot job is removed like a recorded service, any other stays registered. */
export async function unownedProducers(inputs: { platform: NodeJS.Platform; paths: Paths; publisher: { corpusHome: string } | null; savedServices: InstallRecord["services"]; retained: RetainedOwnership }, manager: ServiceManager, producer: ReturnType<typeof resolveSnapshotProducerPaths>,
  context: { signingTools?: ToolRunner }): Promise<{ registered: string[]; setupJobs: UninstallService[] }> {
  const registered: string[] = [];
  const setupJobs: UninstallService[] = [];
  if (inputs.platform !== "darwin") return { registered, setupJobs };
  const expected = { installer: producer.installer, home: inputs.paths.home, corpusHome: inputs.publisher?.corpusHome ?? inputs.paths.corpusHome };
  for (const label of [SNAPSHOT_PRODUCER_LABEL, LEGACY_SNAPSHOT_PRODUCER_LABEL]) {
    if (inputs.retained.service(label) || Object.hasOwn(inputs.savedServices, label)) continue;
    const target: ServiceTarget = { kind: "launchd", label };
    const actual = await manager.inspect(target);
    if (actual.status === "absent") continue;
    if (actual.status === "present" && (await Promise.all(actual.definitions.map(({ path }) => inputs.retained.protects(path)))).includes(true)) {
      throw new Error(`Retained job ownership is ambiguous: ${label}`);
    }
    if (label === SNAPSHOT_PRODUCER_LABEL && actual.status === "present" && await isSetupSnapshotJob(context.signingTools, actual.definitions, expected)) {
      setupJobs.push({ target, definitions: actual.definitions.map((definition) => ({ ...definition })) });
    } else registered.push(label);
  }
  return { registered, setupJobs };
}

/** A member's corpus key the producer key is a hard link of; found by inode, so it is still found once the install record is gone. */
async function linkedMemberKeys(paths: Paths, producerKey: string): Promise<string[]> {
  const producer = await keyIdentity(producerKey);
  const keys = join(paths.cairnState, "keys");
  const linked: string[] = [];
  if (producer !== undefined) for (const name of await directoryNames(keys)) if (/^cairn-[A-Za-z0-9][A-Za-z0-9._-]*-corpus$/u.test(name)) {
    const entry = await keyIdentity(join(keys, name));
    if (entry !== undefined && sameKeyFile(entry, producer)) linked.push(join(keys, name));
  }
  return linked;
}

export async function customCorpusScratch(paths: Paths, corpus: { root: string; nodeId: string } | "unreadable" | undefined, kept: KeptPath[]): Promise<StateEntry[]> {
  if (corpus === undefined || corpus === "unreadable" || dirname(corpus.root) === paths.cairnState) return [];
  let path = join(dirname(corpus.root), `.cairn-corpus-sync-${corpus.nodeId}`);
  if (await entryAt(path) === undefined) return [];
  try {
    // Init resolves the corpus parent before creating scratch; a moved parent's link is not a deletion boundary.
    path = join(await realpath(dirname(corpus.root)), `.cairn-corpus-sync-${corpus.nodeId}`);
    await qualifyPath(dirname(path), []);
    return [{ path, kind: "tree" }];
  } catch (error) {
    kept.push({ path, reason: error instanceof Error ? error.message : String(error), removable: true });
    return [];
  }
}

export function legacyProducerEntries(paths: Paths, platform: NodeJS.Platform, producerKeys: boolean): StateEntry[] {
  const producer = resolveSnapshotProducerPaths(paths, process.platform);
  return [
    ...producerKeys ? [{ path: producer.key, kind: "file" as const }, { path: producer.publicKey, kind: "file" as const }] : [],
    { path: snapshotKeyMarkerPath(producer.key), kind: "file" },
    { path: producer.bin, kind: "tree" },
    ...platform === "darwin" ? [{ path: producer.savedPlist, kind: "file" as const }, { path: producer.legacySavedPlist, kind: "file" as const }] : [],
  ];
}

export function legacySyncFolders(names: readonly string[]): string[] {
  return names.filter((name) => name.startsWith(".cairn-corpus-sync-") || /^\.corpus-auth-[A-Za-z0-9]{6}$/u.test(name));
}

export async function legacyProducerProofs(paths: Paths): Promise<KeptPath[]> {
  const clone = join(paths.corpusHome, "repo");
  if ((await entryAt(clone))?.isDirectory() !== true || !await isGitCheckout(clone)) return [];
  const producer = resolveSnapshotProducerPaths(paths, process.platform);
  const files = [producer.key, producer.publicKey, snapshotKeyMarkerPath(producer.key), ...(await linkedMemberKeys(paths, producer.key)).flatMap((key) => [key, `${key}.pub`])];
  return files.map((path) => ({ path, reason: `a reinstall needs it to adopt ${clone}`, removable: true }));
}

export function createCorpusSyncWindowsServiceManager(environment: NodeJS.ProcessEnv, options: Omit<WindowsTaskServiceOptions, "launcherDirectory"> = {}) {
  return createWindowsTaskServiceManager({ ...options, launcherDirectory: join(resolveCorpusSyncPaths(environment).stateDirectory, "services") });
}

type FileIdentity = Readonly<{ volume: string; fileId: string }>;
type StoppedRunTransition = Readonly<{ phase: string; lockPath: string; anchorPath: string; anchorIdentity: FileIdentity }>;
const LOCK_ONLY_PHASES: ReadonlySet<string> = new Set(["anchor-prepared", "captured", "preservation-refusal"]);
const TRANSITION_LIMIT_BYTES = 65_536;

/**
 * Before uninstall deletes the old sync records, releases the authoring index.lock a stopped run left, so the retained checkout
 * stays usable after reinstall (CAI-3727). Only a lock the transition record proves is the run's own anchor goes.
 */
export async function releaseStoppedRunIndexLock(paths: { runLockPath: string; transitionPath: string }, retained?: RetainedOwnership): Promise<string | undefined> {
  let transition: StoppedRunTransition | null;
  try {
    if (await entryAt(paths.transitionPath) === undefined) return undefined;
    transition = await readStoppedRunTransition(paths.transitionPath);
  } catch { return `Left the authoring index lock unchecked: ${paths.transitionPath} is unreadable.`; }
  if (transition === null || transition.phase === "closed") return undefined;
  if (await retained?.protects(transition.lockPath) || await retained?.protects(transition.anchorPath) || await retained?.protects(paths.runLockPath)) return undefined;
  try { if (await entryAt(transition.lockPath) === undefined) return undefined; }
  catch { /* an unreadable lock is reported as kept below */ }
  const kept = `Left ${transition.lockPath}: remove it once no Git process is using the checkout.`;
  if (!LOCK_ONLY_PHASES.has(transition.phase)) return kept;
  const runLock = await tryTakeRunLock(paths.runLockPath);
  if (runLock.kind !== "held") return kept;
  try { if (!await releaseAnchoredLock(transition, retained)) return undefined; }
  catch { return kept; }
  finally { runLock.lock.release(); }
  return `Released the stopped corpus sync's ${transition.lockPath}.`;
}

// The record must sit private in a private folder and keep one identity across the read, as the sync job wrote it.
async function readStoppedRunTransition(path: string): Promise<StoppedRunTransition | null> {
  return withNativeFileHelper(async () => {
    const folder = await inspectNativeFile(dirname(path), "directory");
    if (folder.kind !== "read" || !folder.private || folder.reparse || folder.realPath !== await realpath(dirname(path))) throw new Error("state-unsafe");
    if (await entryAt(path) === undefined) return null;
    const before = await inspectNativeFile(path, "file");
    if (before.kind !== "read" || !before.private || before.reparse) throw new Error("state-unsafe");
    if (process.platform !== "win32" && ((await lstat(path)).mode & 0o077) !== 0) throw new Error("state-unsafe");
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let bytes: Buffer;
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.size > BigInt(TRANSITION_LIMIT_BYTES)) throw new Error("state-unsafe");
      const buffer = Buffer.alloc(Number(opened.size) + 1);
      const read = await handle.read(buffer, 0, buffer.length, 0);
      const settled = await handle.stat({ bigint: true });
      if (read.bytesRead !== Number(opened.size) || settled.size !== opened.size || settled.mtimeNs !== opened.mtimeNs || settled.ctimeNs !== opened.ctimeNs) throw new Error("state-unsafe");
      bytes = buffer.subarray(0, read.bytesRead);
    } finally { await handle.close(); }
    const after = await inspectNativeFile(path, "file");
    if (after.kind !== "read" || !after.private || after.reparse || !sameIdentity(before.identity, after.identity)) throw new Error("identity-changed-during-read");
    return parseStoppedRunTransition(JSON.parse(bytes.toString("utf8")) as unknown);
  });
}

function parseStoppedRunTransition(value: unknown): StoppedRunTransition {
  const record = value as Partial<Record<keyof StoppedRunTransition, unknown>> | null;
  const identity = record?.anchorIdentity as Partial<FileIdentity> | null | undefined;
  if (typeof record?.phase !== "string" || typeof record.lockPath !== "string" || !isAbsolute(record.lockPath) || typeof record.anchorPath !== "string"
    || !isAbsolute(record.anchorPath) || typeof identity?.volume !== "string" || typeof identity.fileId !== "string") throw new Error("status-invalid");
  return { phase: record.phase, lockPath: record.lockPath, anchorPath: record.anchorPath, anchorIdentity: { volume: identity.volume, fileId: identity.fileId } };
}

// The lock goes first; a lock that is not the anchor keeps the anchor too.
async function releaseAnchoredLock(transition: StoppedRunTransition, retained?: RetainedOwnership): Promise<boolean> {
  for (const path of [transition.lockPath, transition.anchorPath]) {
    if (await retained?.protects(path)) return false;
    if (await isAnchor(path, transition.anchorIdentity)) await unlink(path);
    else if (await entryAt(path) !== undefined) throw new Error(`${path} is not the stopped run's anchor`);
  }
  return true;
}

async function isAnchor(path: string, identity: FileIdentity): Promise<boolean> {
  if (await entryAt(path) === undefined) return false;
  const native = await inspectNativeFile(path, "file");
  if (native.kind !== "read" || native.reparse) throw new Error("recovery-ambiguous");
  return sameIdentity(native.identity, identity);
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.volume === right.volume && left.fileId === right.fileId;
}
