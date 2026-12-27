import { createHash } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { HOST_STATE, type HostStateEntry, type HostStateRoot } from "@cairn/contract/host-state-list";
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
}>;

/** Written last, so a folder without it is a save that did not finish. */
const SET_FILE = "set.json";
const VARIABLES = [HERDR_SOCKET_VARIABLE, HERDR_CONFIG_VARIABLE] as const;
const SQLITE_BUSY = 5;
/** The lock file of a key folder. */
const FOLDER_LOCK = /^write\.sqlite(?:-wal|-shm|-journal)?$/u;

/** The files on the list that exist now. */
function hostStateFiles({ fleetStatePath, roots }: HostStatePaths): StateFile[] {
  const named = (name: string): boolean => !FOLDER_LOCK.test(name) && !/\.(?:original|restore)$/u.test(name);
  return HOST_STATE.flatMap((entry) => [entry.path, ...entry.also ?? []].flatMap((place): StateFile[] => {
    const root = entry.root === "fleet" ? fleetStatePath : roots[entry.root];
    if (root === undefined) return [];
    const path = entry.root === "fleet" ? root + place : join(root, place);
    if (entry.kind === "folder") {
      return !existsSync(path) ? [] : readdirSync(path, { recursive: true, withFileTypes: true }).filter((file) => file.isFile() && named(file.name))
        .map((file) => join(file.parentPath, file.name)).map((each) => ({ entry, live: each, saved: join(entry.name, relative(path, each)) }));
    }
    if (!path.includes("*")) return existsSync(path) ? [{ entry, live: path, saved: entry.also === undefined ? entry.name : join(entry.name, basename(path)) }] : [];
    const [before, after] = basename(path).split("*") as [string, string];
    return !existsSync(dirname(path)) ? [] : readdirSync(dirname(path)).filter((name) => name.startsWith(before) && name.endsWith(after))
      .map((name) => ({ entry, live: join(dirname(path), name), saved: join(entry.name, name) }));
  }));
}

function historyRevision(path: string): string {
  const database = new DatabaseSync(existingDatabaseUri(path, "rw"));
  try { return String(database.prepare("SELECT value FROM store_meta WHERE key = 'schema_revision'").get()?.value); }
  finally { database.close(); }
}

const ALONE = "PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;";

/** Opens a live store, waits for a short writer, and names the store when it stays busy. */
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

function recordedTasks(paths: HostStatePaths): string[] {
  const path = paths.roots.state === undefined ? undefined : join(paths.roots.state, "install-record.json");
  if (path === undefined || !existsSync(path)) return [];
  const { services } = JSON.parse(readFileSync(path, "utf8")) as { services: Record<string, { target: { kind: string; taskName?: string } }> };
  return Object.values(services).flatMap(({ target }) => target.kind === "windows-task" && target.taskName !== undefined ? [target.taskName] : []);
}

const readVariables = async (system: HostSystem): Promise<Record<string, string | null>> =>
  Object.fromEntries(await Promise.all(VARIABLES.map(async (name) => [name, (await system.variable(name, { action: "read" })).value ?? null] as const)));

export async function saveHostState(host: SaveHost, folder: string): Promise<number> {
  const { paths, system, machine, output, historyChangedFrom = REVIEW_HISTORY_CHANGED_FROM } = host;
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
        version: 1, paths, machine, files: files.map(({ entry, live, saved }) => ({ live, saved, sha256: entry.linked === true ? null : sha256(join(folder, saved)) })),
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
