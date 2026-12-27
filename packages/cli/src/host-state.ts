import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, parse, relative, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { parseRevocationDocument, RevocationStateError } from "@cairn/contract/fleet-revocation";
import { HOST_STATE, hostStatePath, unlistedHostState, type HostStateEntry, type HostStateRoot } from "@cairn/contract/host-state-list";
import { createWindowsConfigWriteOperations, securePrivateDirectory } from "@cairn/host-service";
import { REVIEW_HISTORY_CHANGED_FROM } from "@cairn/review-store";
import { existingDatabaseUri, nodeRevocationStateFilesystem } from "@cairn/sidecar";
import { parse as parseToml } from "smol-toml";
import { isHerdrService } from "./host-install-record.ts";
import { sessionTable } from "./member-herdr-restore.ts";
import { checkUnchanged, ORIGINAL_SUFFIX, removeLeftover, RESTORE_CHANGED_EXIT_CODE, settleStoppedSwap, SIDE_SUFFIXES, stagedPath, swapStagedIn, tableDefinitions, whileSidecarStopped, type Output, type Renamer } from "./tracked-work-rollback.ts";
import { HERDR_CONFIG_VARIABLE, HERDR_SOCKET_VARIABLE, type UserEnvironment } from "./windows-user-environment.ts";

/** The parts of a host's state that are not files. */
export type HostSystem = Readonly<{
  readTasks: (names: readonly string[]) => Promise<Readonly<Record<string, string>>>;
  putTasks: (tasks: Readonly<Record<string, string>>, gone: readonly string[]) => Promise<void>;
  variable: UserEnvironment;
  /** The release folder `current` names; undefined when there is no link. A link that cannot be read throws. */
  readRelease: () => string | undefined;
  /** The agents whose own config names Cairn's MCP server. */
  registeredAgents: () => Promise<string[]>;
  /** Why the link cannot be switched to this release, or undefined. */
  releaseProblem: (release: string) => string | undefined;
  switchRelease: (release: string) => Promise<void>;
}>;
export type HostStatePaths = Readonly<{ fleetStatePath: string; roots: Readonly<Partial<Record<Exclude<HostStateRoot, "fleet">, string>>> }>;
/** `nodeId` is undefined when the config that names it cannot be read. */
export type HostMachine = Readonly<{ nodeId: string | undefined; computer: string }>;
type Host = Readonly<{ system: HostSystem | undefined; machine: HostMachine; output: Output; renamer?: Renamer }>;
type SaveHost = Host & Readonly<{ paths: HostStatePaths; historyChangedFrom?: readonly string[] }>;

type StateFile = Readonly<{ entry: HostStateEntry; live: string; saved: string }>;
type SavedSet = Readonly<{
  version: 1;
  /** Where everything was at the save. The config that names these places may be the one that failed. */
  paths: HostStatePaths;
  machine: HostMachine;
  /** `sha256` is null for a linked file: it is the live file itself, and there can be gigabytes of them. */
  files: readonly Readonly<{ live: string; saved: string; sha256: string | null }>[];
  tasks: Readonly<Record<string, string>>;
  variables: Readonly<Record<string, string | null>>;
  release: string | null;
  /** What Cairn's folders hold that is on no list. For a folder: all its files together. */
  /** Listed names that had no file at the save. */
  absent: readonly string[];
  /** Agents with Cairn's MCP server in their own config. */
  registered: readonly string[];
  unlisted: readonly Readonly<{ path: string; bytes: number; modifiedAt: number }>[];
}>;

/** Written last, so a folder without it is a save that did not finish. */
const SET_FILE = "set.json";
/** In the saved set while Herdr's restart is still to be announced, so a second run announces it too. */
const HERDR_FILE = "herdr-went-back";
export const HERDR_WENT_BACK = "Herdr's task went back. Restart it.";
const VARIABLES = [HERDR_SOCKET_VARIABLE, HERDR_CONFIG_VARIABLE] as const;
const SQLITE_BUSY = 5;
/** The lock file of a key folder. */
const FOLDER_LOCK = /^write\.sqlite(?:-wal|-shm|-journal)?$/u;

/** Only "it does not exist" counts as absent. Any other answer would make a set that lacks a file without saying so. */
function present(path: string, name: string): boolean {
  try { return lstatSync(path, { throwIfNoEntry: false }) !== undefined; }
  catch (error) { throw new Error(`${name} cannot be read: ${(error as Error).message}`, { cause: error }); }
}

function filesUnder(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

function unlistedNow({ fleetStatePath, roots }: HostStatePaths): SavedSet["unlisted"] {
  return unlistedHostState({ ...roots, fleet: fleetStatePath }).map((path) => {
    const files = (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true ? filesUnder(path) : [path]).flatMap((file) => lstatSync(file, { throwIfNoEntry: false }) ?? []);
    return { path, bytes: files.reduce((sum, { size }) => sum + size, 0), modifiedAt: files.reduce((newest, { mtimeMs }) => Math.max(newest, mtimeMs), 0) };
  });
}

/** The files on the list that exist now. With an `ending`, those whose name carries it, named without it. */
export function hostStateFiles({ fleetStatePath, roots }: HostStatePaths, ending = ""): StateFile[] {
  const named = (name: string): boolean => !FOLDER_LOCK.test(name) && (ending === "" ? !/\.(?:original|restore)$/u.test(name) : name.endsWith(ending));
  const live = (path: string): string => path.slice(0, path.length - ending.length);
  return HOST_STATE.flatMap((entry) => [entry.path, ...entry.also ?? []].flatMap((place): StateFile[] => {
    const root = entry.root === "fleet" ? fleetStatePath : roots[entry.root];
    if (root === undefined) return [];
    const path = normalize(hostStatePath(entry.root, root, place));
    if (entry.kind === "folder") {
      return !present(path, entry.name) ? [] : filesUnder(path).filter((file) => named(basename(file)))
        .map(live).map((each) => ({ entry, live: each, saved: join(entry.name, relative(path, each)) }));
    }
    if (!path.includes("*")) return present(path + ending, entry.name) ? [{ entry, live: path, saved: entry.also === undefined ? entry.name : join(entry.name, basename(path)) }] : [];
    const [before, after] = basename(path).split("*") as [string, string];
    return !present(dirname(path), entry.name) ? [] : readdirSync(dirname(path)).filter((name) => name.startsWith(before) && name.endsWith(after + ending))
      .map(live).map((name) => ({ entry, live: join(dirname(path), name), saved: join(entry.name, name) }));
  }));
}

function historyRevision(path: string): string {
  const database = new DatabaseSync(existingDatabaseUri(path, "rw"));
  try { return String(database.prepare("SELECT value FROM store_meta WHERE key = 'schema_revision'").get()?.value); }
  finally { database.close(); }
}

const ALONE = "PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;";

/**
 * Opens a live store, waits for a short writer, and names the store when it stays busy. Closing it can fold the WAL into
 * the file: the rows stay the same, the bytes do not. `cairn tracked-work backup` does so too.
 */
async function withLiveStore<Result>({ entry, live }: StateFile, claim: string, action: (store: DatabaseSync) => Result | Promise<Result>): Promise<Result> {
  const store = new DatabaseSync(existingDatabaseUri(live, "rw"), { timeout: 2_000 });
  try {
    store.exec(claim);
    return await action(store);
  } catch (error) {
    if (((error as { errcode?: number }).errcode ?? 0) % 256 === SQLITE_BUSY) throw new StoreBusyError(`${entry.name} is still open in another program.`, { cause: error });
    throw error;
  } finally { store.close(); }
}

class StoreBusyError extends Error {}

async function saveDatabase(file: StateFile, target: string): Promise<void> {
  // Review runs share the in-place ones; nobody may still write one that its own service has closed.
  await withLiveStore(file, file.entry.inPlace === true ? "" : ALONE, (store) => backup(store, target));
  const copy = new DatabaseSync(target);
  try {
    copy.exec("PRAGMA journal_mode = DELETE");
    if (copy.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error(`The saved ${file.entry.name} store failed its integrity check.`);
  } finally { copy.close(); }
}

const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Every task the install record names. `made` is false for one that an install planned and never registered. */
function recordedTasks(paths: HostStatePaths): { name: string; made: boolean }[] {
  const path = paths.roots.state === undefined ? undefined : join(paths.roots.state, "install-record.json");
  if (path === undefined || !present(path, "install-record")) return [];
  try {
    const { services } = JSON.parse(readFileSync(path, "utf8")) as { services: Record<string, { target: { kind: string; taskName?: string }; recorded: unknown }> };
    return Object.values(services).flatMap(({ target, recorded }) => target.kind === "windows-task" && target.taskName !== undefined ? [{ name: target.taskName, made: recorded !== null }] : []);
  } catch (error) {
    // eslint-disable-next-line preserve-caught-error -- a parse error quotes the text it read, and the record can hold keys.
    throw new Error(`The install record cannot be read (${(error as Error).name}).`);
  }
}

const readVariables = async (system: HostSystem): Promise<Record<string, string | null>> =>
  Object.fromEntries(await Promise.all(VARIABLES.map(async (name) => [name, (await system.variable(name, { action: "read" })).value ?? null] as const)));

async function readRecordedTasks(system: HostSystem, paths: HostStatePaths): Promise<Readonly<Record<string, string>>> {
  const recorded = recordedTasks(paths), tasks = await system.readTasks(recorded.map(({ name }) => name));
  const gone = recorded.filter(({ name, made }) => made && tasks[name] === undefined);
  if (gone.length > 0) throw new Error(`The install record names tasks that are not there: ${gone.map(({ name }) => name).join(", ")}.`);
  return tasks;
}

/** A set in there would be named as unlisted by the next save. The roster can be moved into any folder, so its own does not count. */
function insideCairn({ roots }: HostStatePaths, folder: string): boolean {
  const { state, account, connector, config, publisher, notify, launcher, commands } = roots;
  return [state, account, connector, config, publisher, notify, launcher, commands].some((own) => own !== undefined && !/^\.\.(?:[\\/]|$)/u.test(relative(own, folder)) && !isAbsolute(relative(own, folder)));
}

export async function saveHostState(host: SaveHost, folder: string): Promise<number> {
  const { paths, system, machine, output, historyChangedFrom = REVIEW_HISTORY_CHANGED_FROM } = host;
  if (!isAbsolute(folder) || existsSync(folder) || parse(resolve(folder)).root.toLowerCase() !== parse(resolve(paths.fleetStatePath)).root.toLowerCase()) {
    output.warn("The folder must be a new absolute path on the drive that holds Cairn's state.");
    return 1;
  }
  if (insideCairn(paths, folder)) {
    output.warn("The folder must be outside Cairn's own folders.");
    return 1;
  }
  return whileSidecarStopped(paths.fleetStatePath, output, async () => {
    try {
      await securePrivateDirectory(folder);
      const listed = hostStateFiles(paths);
      const absent = HOST_STATE.filter((entry) => (entry.root === "fleet" || paths.roots[entry.root] !== undefined) && !listed.some((file) => file.entry === entry));
      const files = listed.filter(({ entry, live }) =>
        entry.name !== "review-history" || historyChangedFrom.length > 0 && historyChangedFrom.includes(historyRevision(live)));
      for (const file of files) {
        const target = join(folder, file.saved);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        if (file.entry.kind === "sqlite") await saveDatabase(file, target);
        else if (file.entry.linked === true) linkSync(file.live, target);
        else copyFileSync(file.live, target);
      }
      const set: SavedSet = {
        version: 1, paths, machine, files: files.map(({ entry, live, saved }) => ({ live, saved, sha256: entry.linked === true ? null : sha256(join(folder, saved)) })),
        tasks: system === undefined ? {} : await readRecordedTasks(system, paths), variables: system === undefined ? {} : await readVariables(system),
        release: system?.readRelease() ?? null, absent: absent.map(({ name }) => name), registered: await system?.registeredAgents() ?? [], unlisted: unlistedNow(paths),
      };
      writeFileSync(join(folder, SET_FILE), JSON.stringify(set), { flag: "wx", mode: 0o600 });
      const megabytes = files.reduce((sum, { saved }) => sum + statSync(join(folder, saved)).size, 0) / 1e6;
      output.print(`Saved ${files.length} files, ${megabytes.toFixed(1)} MB.`);
      const stores = absent.filter(({ kind }) => kind === "sqlite").map(({ name }) => name);
      if (stores.length > 0) output.print(`Not there, not saved: ${stores.join(", ")}`);
      if (set.unlisted.length > 0) output.print(`Not on Cairn's list, not saved: ${set.unlisted.map(({ path }) => path).join(", ")}`);
      return 0;
    } catch (error) {
      try { rmSync(folder, { recursive: true, force: true }); }
      catch (left) { throw new Error(`${(error as Error).message} The unfinished set is still there: ${(left as Error).message}`, { cause: left }); }
      throw error;
    }
  });
}

const entryOf = (saved: string): HostStateEntry | undefined => HOST_STATE.find(({ name }) => name === saved.split(/[\\/]/u)[0]);

/** The saved set, or why it cannot be used here. */
function readSet(folder: string, machine: HostMachine): SavedSet | string {
  const path = join(folder, SET_FILE);
  if (!isAbsolute(folder) || !existsSync(path)) return "The folder holds no complete saved set.";
  const set = JSON.parse(readFileSync(path, "utf8")) as SavedSet;
  if (set.version !== 1) return "The folder holds no complete saved set.";
  const field = machine.nodeId === undefined ? "computer" : "nodeId";
  if (set.machine[field] !== machine[field]) return `The saved set is from ${set.machine[field] ?? set.machine.computer}.`;
  for (const { saved, sha256: expected } of set.files) {
    if (entryOf(saved) === undefined) return `This build does not know the saved ${saved}.`;
    if (!existsSync(join(folder, saved)) || expected !== null && sha256(join(folder, saved)) !== expected) return `The saved ${saved} is missing or damaged.`;
  }
  return set;
}

/** Who may connect, and as what. Typed names do not count: the live registry stays when this is the same. */
function registeredMachines(bytes: Buffer): string | undefined {
  try {
    const { admitted, revokedHashes } = parseRevocationDocument(bytes.toString("utf8"));
    return JSON.stringify([admitted.map(({ nodeId, secretHash, credentialGeneration, role, crew }) => [nodeId, secretHash, credentialGeneration, role, crew].join(" ")).sort(), [...revokedHashes].sort()]);
  } catch (error) {
    if (error instanceof RevocationStateError) return undefined;
    throw error;
  }
}

/** A list in a form this build cannot read counts as changed, unless its bytes are the saved ones. A missing one holds nothing to lose. */
function sameMachines(live: string, saved: string): boolean {
  if (!existsSync(live)) return true;
  if (!existsSync(saved)) return false;
  const [now, before] = [readFileSync(live), readFileSync(saved)];
  const machines = registeredMachines(now);
  return now.equals(before) || machines !== undefined && machines === registeredMachines(before);
}

/** Setting up a corpus writes this one, an install never does. Undefined for a config that a failed update left unreadable. */
function corpusOwner(path: string): string | null | undefined {
  try { return (JSON.parse(readFileSync(path, "utf8")) as { corpus?: { canonicalNodeId?: string } }).corpus?.canonicalNodeId ?? null; }
  catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The config would go back without the corpus that somebody set up after the save. */
function corpusChanged(set: SavedSet, folder: string): boolean {
  const file = set.files.find(({ saved }) => entryOf(saved)?.name === "config");
  const now = file === undefined ? undefined : corpusOwner(file.live);
  return file !== undefined && now !== undefined && now !== null && now !== corpusOwner(join(folder, file.saved));
}

function changedSince(set: SavedSet, folder: string, output: Output): number {
  const { paths } = set;
  // What only came after the save has nothing to go back to, so it stays.
  const compares = ({ name, after }: HostStateEntry): boolean => after === "refuses" && !set.absent.includes(name);
  const asSaved = ({ live, saved }: StateFile): boolean => existsSync(join(folder, saved)) && readFileSync(live).equals(readFileSync(join(folder, saved)));
  const changed = corpusChanged(set, folder) ? "config" : !set.absent.includes("fleet-registry") && !sameMachines(paths.fleetStatePath, join(folder, "fleet-registry")) ? "fleet-registry"
    : hostStateFiles(paths).find((file) => compares(file.entry) && file.entry.kind === "folder" && !asSaved(file))?.entry.name;
  if (changed !== undefined) {
    output.warn(`Restore blocked by changes in ${changed}.`);
    return RESTORE_CHANGED_EXIT_CODE;
  }
  const compared = HOST_STATE.filter((entry) => compares(entry) && entry.kind === "sqlite");
  return checkUnchanged(compared.map(({ name, path }) => ({ name: name as Parameters<typeof checkUnchanged>[0][number]["name"], livePath: paths.fleetStatePath + path })), folder, output);
}

async function stage({ entry, live, saved }: StateFile, folder: string): Promise<void> {
  const target = stagedPath({ livePath: live });
  mkdirSync(dirname(live), { recursive: true, mode: 0o700 });
  rmSync(target, { force: true });
  if (process.platform === "win32" && entry.keys === true && entry.kind !== "sqlite") {
    // Made private while empty; the bytes then go in as they are.
    await createWindowsConfigWriteOperations().writeNewFile(target, "");
    writeFileSync(target, readFileSync(join(folder, saved)), { flush: true });
    return;
  }
  copyFileSync(join(folder, saved), target);
  if (entry.kind === "sqlite") chmodSync(target, 0o600);
}

const schemaOf = (database: DatabaseSync): string =>
  JSON.stringify([database.prepare("PRAGMA user_version").get()?.user_version, [...tableDefinitions(database, "main")]]);

/** What the old release has to be able to read: a store's tables, a document's version, and Herdr's one setting that Cairn writes. */
async function formOf(file: StateFile): Promise<string> {
  const { entry, live } = file;
  if (entry.linked === true) return "";
  if (entry.kind === "sqlite") {
    try { return await withLiveStore(file, "", schemaOf); }
    catch (error) {
      if (error instanceof StoreBusyError) throw error;
      return `unreadable: ${String(error)}`;
    }
  }
  const text = readFileSync(live, "utf8");
  try {
    return String(entry.name === "herdr-config" ? sessionTable(parseToml(text))?.resume_agents_on_restore : (JSON.parse(text) as { version?: unknown } | null)?.version);
  } catch (error) { return error instanceof Error ? "no version" : String(error); }
}

type Plan = Readonly<{ back: readonly StateFile[]; extra: readonly StateFile[]; inPlace: readonly StateFile[]; missing: readonly string[]; reformed: readonly string[]; appeared: readonly string[] }>;

const names = (files: readonly StateFile[]): string[] => [...new Set(files.map(({ entry }) => entry.name))];

/** What goes back. Reads only. */
async function planRestore(set: SavedSet, folder: string): Promise<Plan> {
  const saved: StateFile[] = set.files.map(({ live, saved: copy }) => ({ live, saved: copy, entry: entryOf(copy)! }));
  const stays = ({ entry }: StateFile): boolean => entry.after === "stays" || entry.name === "fleet-registry";
  const present = saved.filter(({ live }) => existsSync(live));
  const held = new Set(hostStateFiles(set.paths).map(({ entry }) => entry.name));
  // In a folder that stays, its own service removes single files; only an empty one is missing.
  const missing = saved.filter((file) => !existsSync(file.live) && !(stays(file) && file.entry.kind === "folder" && held.has(file.entry.name)));
  const changed: StateFile[] = [];
  for (const file of present) {
    if ((stays(file) || file.entry.inPlace === true) && await formOf(file) !== await formOf({ ...file, live: join(folder, file.saved) })) changed.push(file);
  }
  const reformed = names(changed);
  const back = present.filter((file) => file.entry.inPlace !== true && (stays(file) ? reformed.includes(file.entry.name)
    : file.entry.kind === "sqlite" || !readFileSync(file.live).equals(readFileSync(join(folder, file.saved)))));
  const known = new Set(saved.map(({ live }) => live));
  // A second file of an entry goes with the first one.
  const goes = (file: StateFile): boolean => typeof file.entry.after !== "string" || file.entry.also !== undefined && reformed.includes(file.entry.name);
  return {
    back: [...missing, ...back], inPlace: present.filter(({ entry }) => entry.inPlace === true && reformed.includes(entry.name)),
    extra: hostStateFiles(set.paths).filter((file) => file.entry.inPlace !== true && goes(file) && !known.has(file.live)),
    missing: names(missing), reformed, appeared: set.absent.filter((name) => held.has(name) && typeof HOST_STATE.find((entry) => entry.name === name)?.after === "string"),
  };
}

/** Everything the restore needs free, asked before its first change. */
async function checkFree(set: SavedSet, plan: Plan, system: HostSystem | undefined, output: Output): Promise<void> {
  const problem = set.release === null || system === undefined || system.readRelease() === set.release ? undefined : system.releaseProblem(set.release);
  if (problem !== undefined) throw new Error(problem);
  const stores = hostStateFiles(set.paths).filter(({ entry }) => entry.kind === "sqlite" && entry.inPlace !== true);
  for (const file of [...stores, ...plan.inPlace]) {
    try { await withLiveStore(file, file.entry.inPlace === true ? "BEGIN IMMEDIATE; ROLLBACK;" : ALONE, () => undefined); }
    catch (error) {
      if (error instanceof StoreBusyError) throw error;
      // A damaged store is no reason to stop.
      output.warn(`${file.entry.name}: ${String(error)}`);
    }
  }
}

/** Nothing puts these back, so the operator hears which of them the update may have changed. */
function sayUnlisted(set: SavedSet, output: Output): void {
  let now: SavedSet["unlisted"];
  try { now = unlistedNow(set.paths); }
  catch (error) {
    output.warn(`Cairn's folders cannot be searched for files that are not on its list: ${(error as Error).message}`);
    return;
  }
  const said = set.unlisted.map(({ path, bytes, modifiedAt }) => {
    const live = now.find((each) => each.path === path);
    return `${path} (${live === undefined ? "gone" : live.bytes === bytes && live.modifiedAt === modifiedAt ? "unchanged" : "changed"})`;
  });
  said.push(...now.filter(({ path }) => !set.unlisted.some((each) => each.path === path)).map(({ path }) => `${path} (new)`));
  if (said.length > 0) output.print(`Not on Cairn's list, not put back: ${said.join(", ")}`);
}

/** What the saved set cannot repair or prove. */
async function sayUnfinished(set: SavedSet, system: HostSystem | undefined, output: Output): Promise<void> {
  if (set.files.some((file) => file.sha256 === null)) output.print("Sent images were not checked. They have no checksum.");
  if (system === undefined) return;
  const now = await system.registeredAgents();
  for (const agent of set.registered.filter((name) => !now.includes(name))) output.print(`Cairn's MCP server is gone from ${agent}. Run cairn setup to add it.`);
  const record = set.files.find(({ saved }) => entryOf(saved)?.name === "install-record");
  const intended = record === undefined ? undefined : (JSON.parse(readFileSync(record.live, "utf8")) as { releaseLink?: { intended?: string | null } }).releaseLink?.intended;
  if (typeof intended === "string" && intended !== set.release) output.print(`An install of ${basename(intended)} had not finished before the save.`);
}

/** Finishes what a stopped restore left at every place on the list, also where the save had nothing. */
async function settleEveryPlace(set: SavedSet, renamer: Renamer): Promise<void> {
  const aside = ["", ...SIDE_SUFFIXES].flatMap((side) => hostStateFiles(set.paths, side + ORIGINAL_SUFFIX));
  for (const live of new Set(aside.map((file) => file.live))) await settleStoppedSwap(live, renamer);
  for (const { live } of hostStateFiles(set.paths, stagedPath({ livePath: "" }))) rmSync(stagedPath({ livePath: live }));
}

/** Puts back every task, variable and file of a saved set that does not stay. Each step may run again, so a stopped restore is run once more. */
export async function restoreHostState(host: Host, folder: string): Promise<number> {
  const { system, output, renamer = nodeRevocationStateFilesystem } = host;
  const set = readSet(folder, host.machine);
  if (typeof set === "string") {
    output.warn(set);
    return 1;
  }
  return whileSidecarStopped(set.paths.fleetStatePath, output, async () => {
    await settleEveryPlace(set, renamer);
    const refused = changedSince(set, folder, output);
    if (refused !== 0) return refused;
    const plan = await planRestore(set, folder);
    await checkFree(set, plan, system, output);
    const isCommand = ({ entry }: StateFile): boolean => entry.root === "launcher" || entry.root === "commands";
    const swap = async (commands: boolean): Promise<void> => {
      const originals = await swapStagedIn([...plan.back.filter((file) => isCommand(file) === commands).map(({ live }) => ({ livePath: live })),
        ...plan.extra.filter((file) => isCommand(file) === commands).map(({ live }) => ({ livePath: live, goes: true }))], renamer);
      for (const original of originals) removeLeftover(original, output);
    };
    const herdrFile = join(folder, HERDR_FILE);
    try {
      for (const file of plan.back) await stage(file, folder);
      if (plan.back.some(({ entry, live }) => entry.name === "service-launchers" && isHerdrService(parse(live).name))) writeFileSync(herdrFile, "");
      await putBackSystem(set, system, output, () => { writeFileSync(herdrFile, ""); });
      await swap(false);
      for (const { entry, live, saved } of plan.inPlace) {
        // The same file, whose identity its users have pinned.
        const source = new DatabaseSync(join(folder, saved), { readOnly: true });
        try { await backup(source, live); } finally { source.close(); }
        output.print(`Put back ${entry.name}.`);
      }
      if (system !== undefined && set.release !== null && system.readRelease() !== set.release) await system.switchRelease(set.release);
      // The `cairn` command goes back last: the old release's may not know how to run this restore again.
      await swap(true);
    } finally { for (const { live } of plan.back) removeLeftover(stagedPath({ livePath: live }), output); }
    for (const name of plan.missing) output.print(`${name} was missing. The saved one is used.`);
    for (const name of plan.reformed) output.print(`${name} went back. The update changed its form.`);
    if (plan.back.length > 0) output.print(`Put back: ${names(plan.back).join(", ")}.`);
    if (plan.extra.length > 0) output.print(`Removed what the update added: ${names(plan.extra).join(", ")}.`);
    if (plan.appeared.length > 0) output.print(`Came after the save, not removed: ${plan.appeared.join(", ")}.`);
    sayUnlisted(set, output);
    await sayUnfinished(set, system, output);
    if (existsSync(herdrFile)) {
      output.print(HERDR_WENT_BACK);
      rmSync(herdrFile);
    }
    return 0;
  });
}

/** Tasks and variables. The record that names the failed release's tasks is still in place here. */
async function putBackSystem(set: SavedSet, system: HostSystem | undefined, output: Output, herdrGoesBack: () => void): Promise<void> {
  if (system === undefined) return;
  let added: string[] = [];
  try { added = recordedTasks(set.paths).map(({ name }) => name); }
  catch (error) { output.warn(`The update's install record cannot be read (${(error as Error).name}). Tasks it added stay.`); }
  const now = await system.readTasks([...new Set([...Object.keys(set.tasks), ...added])]);
  const tasks = Object.fromEntries(Object.entries(set.tasks).filter(([name, xml]) => now[name] !== xml));
  const gone = Object.keys(now).filter((name) => set.tasks[name] === undefined);
  if (Object.keys(tasks).some(isHerdrService)) herdrGoesBack();
  if (Object.keys(tasks).length + gone.length > 0) await system.putTasks(tasks, gone);
  const variables = await readVariables(system);
  for (const [name, value] of Object.entries(set.variables)) {
    if (variables[name] !== value) await system.variable(name, value === null ? { action: "delete" } : { action: "set", value });
  }
}
