import { createHash } from "node:crypto";
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, parse, relative, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { HOST_STATE, hostStatePath, unlistedHostState, type HostStateEntry, type HostStateRoot } from "@cairn/contract/host-state-list";
import { securePrivateDirectory } from "@cairn/host-service";
import { REVIEW_HISTORY_CHANGED_FROM } from "@cairn/review-store";
import { existingDatabaseUri } from "@cairn/sidecar";
import { whileSidecarStopped, type Output } from "./tracked-work-rollback.ts";
import { HERDR_CONFIG_VARIABLE, HERDR_SOCKET_VARIABLE, type UserEnvironment } from "./windows-user-environment.ts";

/** The parts of a host's state that are not files. */
export type HostSystem = Readonly<{
  readTasks: (names: readonly string[]) => Promise<Readonly<Record<string, string>>>;
  variable: UserEnvironment;
  /** The release folder `current` names; undefined when there is no link. A link that cannot be read throws. */
  readRelease: () => string | undefined;
}>;
export type HostStatePaths = Readonly<{ fleetStatePath: string; roots: Readonly<Partial<Record<Exclude<HostStateRoot, "fleet">, string>>> }>;
type HostMachine = Readonly<{ nodeId: string; computer: string }>;
type SaveHost = Readonly<{ system: HostSystem | undefined; machine: HostMachine; output: Output; paths: HostStatePaths; historyChangedFrom?: readonly string[] }>;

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
  unlisted: readonly Readonly<{ path: string; bytes: number; modifiedAt: number }>[];
}>;

/** Written last, so a folder without it is a save that did not finish. */
const SET_FILE = "set.json";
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

/** The files on the list that exist now. */
function hostStateFiles({ fleetStatePath, roots }: HostStatePaths): StateFile[] {
  const named = (name: string): boolean => !FOLDER_LOCK.test(name) && !/\.(?:original|restore)$/u.test(name);
  return HOST_STATE.flatMap((entry) => [entry.path, ...entry.also ?? []].flatMap((place): StateFile[] => {
    const root = entry.root === "fleet" ? fleetStatePath : roots[entry.root];
    if (root === undefined) return [];
    const path = normalize(hostStatePath(entry.root, root, place));
    if (entry.kind === "folder") {
      return !present(path, entry.name) ? [] : filesUnder(path).filter((file) => named(basename(file)))
        .map((each) => ({ entry, live: each, saved: join(entry.name, relative(path, each)) }));
    }
    if (!path.includes("*")) return present(path, entry.name) ? [{ entry, live: path, saved: entry.also === undefined ? entry.name : join(entry.name, basename(path)) }] : [];
    const [before, after] = basename(path).split("*") as [string, string];
    return !present(dirname(path), entry.name) ? [] : readdirSync(dirname(path)).filter((name) => name.startsWith(before) && name.endsWith(after))
      .map((name) => ({ entry, live: join(dirname(path), name), saved: join(entry.name, name) }));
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
        release: system?.readRelease() ?? null, absent: absent.map(({ name }) => name), unlisted: unlistedNow(paths),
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
