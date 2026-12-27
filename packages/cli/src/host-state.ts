import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { HOST_STATE, type HostStateEntry, type HostStateRoot } from "@cairn/contract/host-state-list";
import { createWindowsConfigWriteOperations, securePrivateDirectory } from "@cairn/host-service";
import { REVIEW_HISTORY_CHANGED_FROM } from "@cairn/review-store";
import { existingDatabaseUri, nodeRevocationStateFilesystem } from "@cairn/sidecar";
import { isHerdrService } from "./host-install-record.ts";
import { checkUnchanged, removeLeftover, settleStoppedSwap, stagedPath, swapStagedIn, tableDefinitions, whileSidecarStopped, type Output, type Renamer } from "./tracked-work-rollback.ts";
import { HERDR_CONFIG_VARIABLE, HERDR_SOCKET_VARIABLE, type UserEnvironment } from "./windows-user-environment.ts";

/** The parts of a host's state that are not files. */
export type HostSystem = Readonly<{
  readTasks: (names: readonly string[]) => Promise<Readonly<Record<string, string>>>;
  putTasks: (tasks: Readonly<Record<string, string>>, gone: readonly string[]) => Promise<void>;
  variable: UserEnvironment;
  /** The release folder `current` names; undefined when there is no link. */
  readRelease: () => string | undefined;
  switchRelease: (release: string) => Promise<void>;
}>;
export type HostStatePaths = Readonly<{ fleetStatePath: string; roots: Readonly<Partial<Record<Exclude<HostStateRoot, "fleet">, string>>> }>;
type Host = Readonly<{ system: HostSystem | undefined; output: Output; renamer?: Renamer }>;
type SaveHost = Host & Readonly<{ paths: HostStatePaths; historyChangedFrom?: readonly string[] }>;

type StateFile = Readonly<{ entry: HostStateEntry; live: string; saved: string }>;
type SavedSet = Readonly<{
  version: 1;
  /** Where everything was at the save. The config that names these places may be the one that failed. */
  paths: HostStatePaths;
  files: readonly Readonly<{ live: string; saved: string }>[];
  tasks: Readonly<Record<string, string>>;
  variables: Readonly<Record<string, string | null>>;
  release: string | null;
}>;

/** Written last, so a folder without it is a save that did not finish. */
const SET_FILE = "set.json";
const RESTORE_CHANGED_EXIT_CODE = 2;
export const HERDR_WENT_BACK = "Herdr's task went back. Restart it.";
const VARIABLES = [HERDR_SOCKET_VARIABLE, HERDR_CONFIG_VARIABLE] as const;
const SQLITE_BUSY = 5;
/** The lock file of a key folder. */
const FOLDER_LOCK = /^write\.sqlite(?:-wal|-shm|-journal)?$/u;

/** The files on the list that exist now. */
export function hostStateFiles({ fleetStatePath, roots }: HostStatePaths): StateFile[] {
  return HOST_STATE.flatMap((entry) => {
    const root = entry.root === "fleet" ? fleetStatePath : roots[entry.root];
    if (root === undefined) return [];
    const path = entry.root === "fleet" ? root + entry.path : join(root, entry.path);
    if (entry.kind === "folder") {
      return !existsSync(path) ? [] : readdirSync(path, { recursive: true, withFileTypes: true }).filter((file) => file.isFile() && !FOLDER_LOCK.test(file.name))
        .map((file) => join(file.parentPath, file.name)).map((live) => ({ entry, live, saved: join(entry.name, relative(path, live)) }));
    }
    if (!path.includes("*")) return existsSync(path) ? [{ entry, live: path, saved: entry.name }] : [];
    const [before, after] = basename(path).split("*") as [string, string];
    return !existsSync(dirname(path)) ? [] : readdirSync(dirname(path)).filter((name) => name.startsWith(before) && name.endsWith(after))
      .map((name) => ({ entry, live: join(dirname(path), name), saved: join(entry.name, name) }));
  });
}

function historyRevision(path: string): string {
  const database = new DatabaseSync(existingDatabaseUri(path, "rw"));
  try { return String(database.prepare("SELECT value FROM store_meta WHERE key = 'schema_revision'").get()?.value); }
  finally { database.close(); }
}

async function saveDatabase({ entry, live }: StateFile, target: string): Promise<void> {
  const source = new DatabaseSync(existingDatabaseUri(live, "rw"), { timeout: 2_000 });
  try {
    // Nobody may still write a store its own service has closed; review runs share the in-place ones.
    if (entry.inPlace !== true) source.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;");
    await backup(source, target);
  } catch (error) {
    if (((error as { errcode?: number }).errcode ?? 0) % 256 === SQLITE_BUSY) throw new Error(`${entry.name} is still open in another program.`, { cause: error });
    throw error;
  } finally { source.close(); }
  const copy = new DatabaseSync(target);
  try {
    copy.exec("PRAGMA journal_mode = DELETE");
    if (copy.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error(`The saved ${entry.name} store failed its integrity check.`);
  } finally { copy.close(); }
}

function recordedTasks(paths: HostStatePaths): string[] {
  const path = paths.roots.state === undefined ? undefined : join(paths.roots.state, "install-record.json");
  if (path === undefined || !existsSync(path)) return [];
  const { services } = JSON.parse(readFileSync(path, "utf8")) as { services: Record<string, { target: { kind: string; taskName?: string } }> };
  return Object.values(services).flatMap(({ target }) => target.kind === "windows-task" && target.taskName !== undefined ? [target.taskName] : []);
}

const readVariables = async (system: HostSystem): Promise<Record<string, string | null>> =>
  Object.fromEntries(await Promise.all(VARIABLES.map(async (name) => [name, (await system.variable(name, { action: "read" })).value ?? null] as const)));

export async function saveHostState(host: SaveHost, folder: string): Promise<number> {
  const { paths, system, output, historyChangedFrom = REVIEW_HISTORY_CHANGED_FROM } = host;
  if (!isAbsolute(folder) || existsSync(folder) || parse(resolve(folder)).root.toLowerCase() !== parse(resolve(paths.fleetStatePath)).root.toLowerCase()) {
    output.warn("The folder must be a new absolute path on the drive that holds Cairn's state.");
    return 1;
  }
  return whileSidecarStopped(paths.fleetStatePath, output, async () => {
    try {
      await securePrivateDirectory(folder);
      const files = hostStateFiles(paths).filter(({ entry, live }) =>
        entry.name !== "review-history" || historyChangedFrom.length > 0 && historyChangedFrom.includes(historyRevision(live)));
      for (const file of files) {
        const target = join(folder, file.saved);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        if (file.entry.kind === "sqlite") await saveDatabase(file, target);
        else if (file.entry.linked === true) linkSync(file.live, target);
        else copyFileSync(file.live, target);
      }
      const set: SavedSet = {
        version: 1, paths, files: files.map(({ live, saved }) => ({ live, saved })),
        tasks: await system?.readTasks(recordedTasks(paths)) ?? {}, variables: system === undefined ? {} : await readVariables(system),
        release: system?.readRelease() ?? null,
      };
      writeFileSync(join(folder, SET_FILE), JSON.stringify(set), { flag: "wx", mode: 0o600 });
      const megabytes = files.reduce((sum, { saved }) => sum + statSync(join(folder, saved)).size, 0) / 1e6;
      output.print(`Saved ${files.length} files, ${megabytes.toFixed(1)} MB.`);
      return 0;
    } catch (error) {
      rmSync(folder, { recursive: true, force: true });
      throw error;
    }
  });
}

function readSet(folder: string): SavedSet | undefined {
  const path = join(folder, SET_FILE);
  if (!isAbsolute(folder) || !existsSync(path)) return undefined;
  const set = JSON.parse(readFileSync(path, "utf8")) as SavedSet;
  return set.version === 1 && set.files.every(({ saved }) => existsSync(join(folder, saved))) ? set : undefined;
}

/** Who may connect. A machine reports its own name by itself, so names do not count. */
function registeredMachines(bytes: Buffer): string | undefined {
  try {
    const { admitted, revokedHashes } = JSON.parse(bytes.toString("utf8")) as { admitted: { nodeId: string; secretHash: string }[]; revokedHashes: string[] };
    return JSON.stringify([admitted.map(({ nodeId, secretHash }) => [nodeId, secretHash]).sort(), [...revokedHashes].sort()]);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return undefined;
    throw error;
  }
}

/** A list in a form this build cannot read counts as changed, unless its bytes are the saved ones. */
function sameMachines(live: string, saved: string): boolean {
  if (!existsSync(live) || !existsSync(saved)) return existsSync(live) === existsSync(saved);
  const [now, before] = [readFileSync(live), readFileSync(saved)];
  const machines = registeredMachines(now);
  return now.equals(before) || machines !== undefined && machines === registeredMachines(before);
}

function changedSince(paths: HostStatePaths, folder: string, output: Output): number {
  if (!sameMachines(paths.fleetStatePath, join(folder, "fleet-registry"))) {
    output.warn("Restore blocked by changes in fleet-registry.");
    return RESTORE_CHANGED_EXIT_CODE;
  }
  const compared = HOST_STATE.filter((entry) => entry.refuseIfChanged === true && entry.kind === "sqlite");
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
  chmodSync(target, 0o600);
}

function sameFile(first: string, second: string): boolean {
  const [left, right] = [statSync(first, { bigint: true }), statSync(second, { bigint: true })];
  return left.dev === right.dev && left.ino === right.ino;
}

const schemaOf = (database: DatabaseSync): string =>
  JSON.stringify([database.prepare("PRAGMA user_version").get()?.user_version, [...tableDefinitions(database, "main")]]);

/** Writes the saved rows into the same file, whose identity its users have pinned. */
async function putInPlace({ entry, live }: StateFile, saved: string, output: Output): Promise<void> {
  const source = new DatabaseSync(saved, { readOnly: true });
  try {
    const current = new DatabaseSync(existingDatabaseUri(live, "rw"), { timeout: 2_000 });
    let changed: boolean;
    try { changed = schemaOf(current) !== schemaOf(source); } finally { current.close(); }
    if (!changed) return;
    await backup(source, live);
    output.print(`Put back ${entry.name}.`);
  } finally { source.close(); }
}

/** Puts back every task, variable and file of a saved set. Each step may run again, so a stopped restore is run once more. */
export async function restoreHostState(host: Host, folder: string): Promise<number> {
  const { system, output, renamer = nodeRevocationStateFilesystem } = host;
  const set = readSet(folder);
  if (set === undefined) {
    output.warn("The folder holds no complete saved set.");
    return 1;
  }
  const { paths } = set;
  return whileSidecarStopped(paths.fleetStatePath, output, async () => {
    for (const { live } of set.files) await settleStoppedSwap(live, renamer);
    const refused = changedSince(paths, folder, output);
    if (refused !== 0) return refused;
    const entryOf = (saved: string): HostStateEntry => HOST_STATE.find(({ name }) => name === saved.split(/[\\/]/u)[0])!;
    const saved: StateFile[] = set.files.map((file) => ({ ...file, entry: entryOf(file.saved) }));
    const swapped = saved.filter(({ entry }) => entry.inPlace !== true);
    const differs = ({ entry, live, saved: copy }: StateFile): boolean => !existsSync(live) || entry.stays !== true && (entry.kind === "sqlite"
      || (entry.linked === true ? !sameFile(live, join(folder, copy)) : !readFileSync(live).equals(readFileSync(join(folder, copy)))));
    const changed = swapped.filter(differs);
    const known = new Set(saved.map(({ live }) => live));
    const extra = hostStateFiles(paths).filter(({ entry, live }) => entry.inPlace !== true && entry.stays !== true && !known.has(live));
    const isCommand = ({ entry }: StateFile): boolean => entry.root === "launcher";
    const swap = async (commands: boolean): Promise<void> => {
      const originals = await swapStagedIn([...changed.filter((file) => isCommand(file) === commands).map(({ live }) => ({ livePath: live })),
        ...extra.filter((file) => isCommand(file) === commands).map(({ live }) => ({ livePath: live, goes: true }))], renamer);
      for (const original of originals) removeLeftover(original, output);
    };
    try {
      for (const file of changed) await stage(file, folder);
      const herdr = await putBackSystem(set, paths, system);
      await swap(false);
      if (herdr || changed.some(({ entry, live }) => entry.name === "service-launchers" && isHerdrService(parse(live).name))) output.print(HERDR_WENT_BACK);
      for (const file of saved) if (file.entry.inPlace === true) await putInPlace(file, join(folder, file.saved), output);
      if (system !== undefined && set.release !== null && system.readRelease() !== set.release) await system.switchRelease(set.release);
      // The `cairn` command goes back last: the old release's may not know how to run this restore again.
      await swap(true);
    } finally { for (const { live } of changed) removeLeftover(stagedPath({ livePath: live }), output); }
    output.print(`Put back ${changed.length} files and removed ${extra.length}.`);
    return 0;
  });
}

/** Tasks and variables. The record that names the failed release's tasks is still in place here. True when Herdr's task changed. */
async function putBackSystem(set: SavedSet, paths: HostStatePaths, system: HostSystem | undefined): Promise<boolean> {
  if (system === undefined) return false;
  const now = await system.readTasks([...new Set([...Object.keys(set.tasks), ...recordedTasks(paths)])]);
  const tasks = Object.fromEntries(Object.entries(set.tasks).filter(([name, xml]) => now[name] !== xml));
  const gone = Object.keys(now).filter((name) => set.tasks[name] === undefined);
  if (Object.keys(tasks).length + gone.length > 0) await system.putTasks(tasks, gone);
  const variables = await readVariables(system);
  for (const [name, value] of Object.entries(set.variables)) {
    if (variables[name] !== value) await system.variable(name, value === null ? { action: "delete" } : { action: "set", value });
  }
  return Object.keys(tasks).some(isHerdrService);
}
