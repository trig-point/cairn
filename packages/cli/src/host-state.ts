import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, parse, relative, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { PERSON_CHECK_FILE_NAME } from "@cairn/contract";
import { CONFIG_FILE_MODE, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { parseRevocationDocument, RevocationStateError } from "@cairn/contract/fleet-revocation";
import { HOST_STATE, hostStatePath, LEFT_BY_A_RESTORE, unlistedHostState, type HostStateEntry, type HostStateRoot } from "@cairn/contract/host-state-list";
import { createWindowsConfigWriteOperations, securePrivateDirectory } from "@cairn/host-service";
import { REVIEW_HISTORY_CHANGED_FROM } from "@cairn/review-store";
import { existingDatabaseUri, nodeRevocationStateFilesystem, personCheckLatchNameForScope, readInboxNoticeSnapshot, type InboxNoticeSnapshot } from "@cairn/sidecar";
import { parse as parseToml } from "smol-toml";
import { LANE_CANARY_NAME } from "@cairn/connector";
import { isHerdrService } from "./host-install-record.ts";
import { sessionTable } from "./member-herdr-restore.ts";
import { ORIGINAL_SUFFIX, removeLeftover, RESTORE_CHANGED_EXIT_CODE, SIDE_SUFFIXES, stagedPath, storeChanges, storeSchema, whileSidecarStopped, type Output, type Renamer } from "./tracked-work-rollback.ts";
import { retiredTaskMayBeAbsent } from "./uninstall-legacy-corpus.ts";
import { HERDR_CONFIG_VARIABLE, HERDR_SOCKET_VARIABLE, type UserEnvironment } from "./windows-user-environment.ts";
import { prepareRestoredInbox } from "./host-writes.ts";

type Unread = Readonly<{ agent: string; reason: string }>;
/** The parts of a host's state that are not files. */
export type HostSystem = Readonly<{
  readTasks: (names: readonly string[]) => Promise<Readonly<Record<string, string>>>;
  /** Registers `tasks`, on or off as their definition says, and starts none; removes `gone` and switches `off` off, each if it is there. */
  putTasks: (tasks: Readonly<Record<string, string>>, gone: readonly string[], off: readonly string[]) => Promise<void>;
  /** Which of these tasks still have a program running; a task that is switched off can have one too. */
  running: (names: readonly string[]) => Promise<readonly string[]>;
  variable: UserEnvironment;
  /** The release folder `current` names; undefined when there is no link. A link that cannot be read throws. */
  readRelease: () => string | undefined;
  /** The agents whose own config names Cairn's MCP server, and those whose config cannot be read. */
  registeredAgents: () => Promise<Readonly<{ found: string[]; unread: Unread[] }>>;
  /** Why the link cannot be switched to this release, or undefined. */
  releaseProblem: (release: string) => string | undefined;
  switchRelease: (release: string) => Promise<void>;
}>;
export type HostStatePaths = Readonly<{ fleetStatePath: string; roots: Readonly<Partial<Record<Exclude<HostStateRoot, "fleet">, string>>> }>;
/** `nodeId` is undefined when the config that names it cannot be read. */
type HostMachine = Readonly<{ nodeId: string | undefined; computer: string }>;
type Host = Readonly<{ system: HostSystem | undefined; machine: HostMachine; output: Output; renamer?: Renamer; /** What a person runs for `cairn`: this release's own program, because the restore puts the old command back. */ program: string }>;
type SaveHost = Host & Readonly<{ paths: HostStatePaths; historyChangedFrom?: readonly string[]; forUpdate?: boolean }>;

type StateFile = Readonly<{ entry: HostStateEntry; live: string; saved: string }>;
type SavedSet = Readonly<{
  version: 1;
  forUpdate?: true;
  /** Where everything was at the save. The config that names these places may be the one that failed. */
  paths: HostStatePaths;
  machine: HostMachine;
  /** `sha256` is null for a linked file: it is the live file itself, and there can be gigabytes of them. */
  files: readonly Readonly<{ live: string; saved: string; sha256: string | null; liveDigests?: readonly (string | null)[] }>[];
  tasks: Readonly<Record<string, string>>;
  variables: Readonly<Record<string, string | null>>;
  release: string | null;
  /** Listed names that had no file at the save. */
  absent: readonly string[];
  /** Agents with Cairn's MCP server in their own config. */
  registered: readonly string[];
  /** What Cairn's folders hold that is on no list. For a folder: all its files together. */
  unlisted: readonly Readonly<{ path: string; bytes: number; modifiedAt: number }>[];
}>;

/** Written last, so a folder without it is a save that did not finish. */
const SET_FILE = "set.json";
/** In the saved set from before the first change until the restore has ended. */
const PLAN_FILE = "restore-plan.json";
export const RESTORE_DONE_FILE = "restore-done.json";
export const RESTORE_INTERRUPTED_CHANGED_EXIT_CODE = 3;
export const RESTORE_REFUSED_EXIT_CODE = 4;
export const HERDR_WENT_BACK = "Herdr's task went back. Restart it.";
const VARIABLES = [HERDR_SOCKET_VARIABLE, HERDR_CONFIG_VARIABLE] as const;
const SQLITE_BUSY = 5;
/** The lock file of a key folder. */
const FOLDER_LOCK = /^write\.sqlite(?:-wal|-shm|-journal)?$/u;

const LEFT_BESIDE = new RegExp(`${LEFT_BY_A_RESTORE}$`, "u");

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

/** The files on the list that exist now, without what a restore left beside them. */
export function hostStateFiles({ fleetStatePath, roots }: HostStatePaths, entries = HOST_STATE): StateFile[] {
  const named = (name: string): boolean => !FOLDER_LOCK.test(name) && !LEFT_BESIDE.test(name);
  return entries.flatMap((entry) => [entry.path, ...entry.also ?? []].flatMap((place): StateFile[] => {
    const root = entry.root === "fleet" ? fleetStatePath : roots[entry.root];
    if (root === undefined) return [];
    const path = normalize(hostStatePath(entry.root, root, place));
    if (entry.kind === "folder") {
      return !present(path, entry.name) ? [] : filesUnder(path).filter((file) => named(basename(file)))
        .map((each) => ({ entry, live: each, saved: join(entry.name, relative(path, each)) }));
    }
    if (!path.includes("*")) return present(path, entry.name) ? [{ entry, live: path, saved: entry.also === undefined ? entry.name : join(entry.name, basename(path)) }] : [];
    const [before, after] = basename(path).split("*") as [string, string];
    return !present(dirname(path), entry.name) ? [] : readdirSync(dirname(path)).filter((name) => name.startsWith(before) && name.endsWith(after) && named(name))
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
    if (((error as { errcode?: number }).errcode ?? 0) % 256 === SQLITE_BUSY) throw new StoreBusyError(`${entry.name} is still open in another program. Stop Cairn's tasks first.`, { cause: error });
    throw error;
  } finally { store.close(); }
}

class StoreBusyError extends Error {}

/** Throws when another program has the store open. Returns why it cannot be opened at all: a damaged store is no reason to stop. */
async function checkClosed(file: StateFile): Promise<string | undefined> {
  try { await withLiveStore(file, file.entry.inPlace === true ? "BEGIN IMMEDIATE; ROLLBACK;" : ALONE, () => undefined); }
  catch (error) {
    if (error instanceof StoreBusyError) throw error;
    return String(error);
  }
  return undefined;
}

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

async function readRecordedTasks(system: HostSystem, paths: HostStatePaths): Promise<Readonly<{ tasks: Readonly<Record<string, string>>; retiredAbsent: readonly string[] }>> {
  const recorded = recordedTasks(paths), tasks = await system.readTasks(recorded.map(({ name }) => name));
  const gone = recorded.filter(({ name, made }) => made && tasks[name] === undefined);
  const required = gone.filter(({ name }) => !retiredTaskMayBeAbsent(name));
  if (required.length > 0) throw new Error(`The install record names tasks that are not there: ${required.map(({ name }) => name).join(", ")}.`);
  return { tasks, retiredAbsent: gone.map(({ name }) => name) };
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
      const liveDigests = new Map<string, (string | null)[]>();
      for (const file of files) {
        const target = join(folder, file.saved);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        if (file.entry.kind === "sqlite") {
          await saveDatabase(file, target);
          if (host.forUpdate === true) liveDigests.set(file.live, storeDigests(file.live));
        } else if (file.entry.linked === true) linkSync(file.live, target);
        else copyFileSync(file.live, target);
      }
      const registered = await system?.registeredAgents() ?? { found: [], unread: [] };
      unreadLines(registered.unread).forEach(output.warn);
      const { tasks, retiredAbsent } = system === undefined ? { tasks: {}, retiredAbsent: [] } : await readRecordedTasks(system, paths);
      const set: SavedSet = {
        version: 1, paths, machine, files: files.map(({ entry, live, saved }) => {
          const original = liveDigests.get(live);
          return { live, saved, sha256: entry.linked === true ? null : sha256(join(folder, saved)), ...(original === undefined ? {} : { liveDigests: original }) };
        }),
        ...(host.forUpdate === true ? { forUpdate: true } : {}),
        tasks, variables: system === undefined ? {} : await readVariables(system),
        release: system?.readRelease() ?? null, absent: absent.map(({ name }) => name), registered: registered.found, unlisted: unlistedNow(paths),
      };
      writeFileSync(join(folder, SET_FILE), JSON.stringify(set), { flag: "wx", mode: 0o600 });
      const megabytes = files.reduce((sum, { saved }) => sum + statSync(join(folder, saved)).size, 0) / 1e6;
      output.print(`Saved ${files.length} files, ${megabytes.toFixed(1)} MB.`);
      const stores = absent.filter(({ kind }) => kind === "sqlite").map(({ name }) => name);
      if (stores.length > 0) output.print(`Not there, not saved: ${stores.join(", ")}`);
      if (retiredAbsent.length > 0) output.print(`Retired ${retiredAbsent.length === 1 ? "task" : "tasks"} not there, not saved: ${retiredAbsent.join(", ")}`);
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
  const lists = [set.files, set.absent, set.registered, set.unlisted], records = [set.paths, set.machine, set.tasks, set.variables];
  if (set.version !== 1 || set.release === undefined || !lists.every(Array.isArray) || !records.every((value) => typeof value === "object")) return "The folder holds no complete saved set.";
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
function corpusChanged({ live, saved }: StateFile, folder: string): boolean {
  const now = corpusOwner(live);
  return now !== undefined && now !== null && now !== corpusOwner(join(folder, saved));
}

/** Leaves out what is never written back, so nothing here mistakes such a file for a missing or changed one. */
const savedFiles = (set: SavedSet): StateFile[] => set.files.map(({ live, saved }) => ({ live, saved, entry: entryOf(saved)! })).filter(({ entry }) => entry.after !== "kept");

/** What was there at the save and is gone. In a folder that stays, its own service removes single files; only an empty one is missing. */
function missingFiles(set: SavedSet): StateFile[] {
  const held = new Set(hostStateFiles(set.paths).map(({ entry }) => entry.name));
  return savedFiles(set).filter(({ entry, live }) => !existsSync(live) && !(entry.after === "stays" && entry.kind === "folder" && held.has(entry.name)));
}

/** `files` hold what a person or an agent entered after the save. `unclear`: nobody can tell, so nothing may go back. */
type Changes = Readonly<{ files: ReadonlySet<string>; lines: readonly string[]; unclear: readonly string[] }>;

async function changesSince(set: SavedSet, folder: string): Promise<Changes> {
  const files = new Set<string>(), lines: string[] = [], unclear: string[] = [], saved = savedFiles(set);
  // What only came after the save has nothing to go back to, so it stays.
  const compares = ({ name, after }: HostStateEntry): boolean => after === "refuses" && !set.absent.includes(name);
  const changed = (what: string, ...lives: string[]): void => {
    lines.push(`Restore blocked by changes in ${what}.`);
    lives.forEach((live) => files.add(live));
  };
  for (const file of saved) {
    if (file.entry.name === "config" && corpusChanged(file, folder)) changed("config", file.live);
    if (file.entry.name === "fleet-registry" && !sameMachines(file.live, join(folder, file.saved))) {
      changed("fleet-registry", file.live);
      lines.push("If the saved machine list comes back, a machine that was removed since can connect again.");
    }
  }
  const asSaved = ({ live, saved: copy }: StateFile): boolean => existsSync(live) && existsSync(join(folder, copy)) && readFileSync(live).equals(readFileSync(join(folder, copy)));
  // The saved files too: one that is gone was taken away, and must not come back without a word.
  const known = new Map([...hostStateFiles(set.paths), ...saved].map((file) => [file.live, file]));
  for (const entry of HOST_STATE.filter((each) => compares(each) && each.kind === "folder")) {
    const others = [...known.values()].filter((file) => file.entry === entry && !asSaved(file)).map(({ live }) => live);
    if (others.length > 0) changed(`${entry.name}: ${others.map((live) => basename(live)).sort().join(", ")}`, ...others);
  }
  const stores = saved.filter(({ entry }) => compares(entry) && entry.kind === "sqlite"), empty = stores.filter(({ live }) => existsSync(live) && statSync(live).size === 0);
  unclear.push(...empty.map(({ entry, live }) => `The ${entry.name} store is empty, and what it held is not known: ${live}`));
  const compared = stores.filter((file) => !empty.includes(file)).map(({ entry, live }) => ({ name: entry.name as Parameters<typeof storeChanges>[0][number]["name"], livePath: live }));
  for (const change of storeChanges(compared, folder)) {
    if ("tables" in change) {
      change.tables.forEach((table) => { changed(`${change.name}.${table}`, change.livePath); });
      if (change.rest !== undefined) lines.push(`The other tables of ${change.name} cannot be compared: ${change.rest}`);
    } else if (change.damaged) {
      await checkClosed(stores.find(({ live }) => live === change.livePath)!);
      lines.push(`Restore blocked: the ${change.name} store is damaged (${change.problem})`);
      files.add(change.livePath);
    } else unclear.push(`Cannot compare the ${change.name} store: ${change.problem}`);
  }
  return { files, lines, unclear };
}

type StrippedPersonKeys = { text: string; latches: ReadonlyMap<string, number> };

function stripPendingPersonKey(target: string): StrippedPersonKeys | undefined {
  const text = readFileSync(target, "utf8");
  let state: unknown;
  try { state = JSON.parse(text); }
  catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (!record(state)) return;
  const scopes = record(state.web) ? Object.entries(state.web) : [];
  const latches = new Map<string, number>();
  let changed = false;
  for (const [scope, entry] of [["", state], ...scopes] as const) {
    if (!record(entry) || !Object.hasOwn(entry, "pending")) continue;
    const latch = personCheckLatchNameForScope(scope);
    const deadline = record(entry.pending) ? entry.pending.activatesAt : undefined;
    if (latch !== undefined && typeof deadline === "number") latches.set(latch, deadline);
    delete entry.pending;
    changed = true;
  }
  if (!changed) return;
  const stripped = JSON.stringify(state);
  writeFileSync(target, stripped, { flush: true });
  return { text: stripped, latches };
}

function copyStagedFile(file: StateFile, folder: string, target: string): void {
  copyFileSync(join(folder, file.saved), target);
  if (file.entry.kind === "sqlite" || file.entry.keys === true) chmodSync(target, CONFIG_FILE_MODE);
}

async function stage({ entry, live, saved }: StateFile, folder: string): Promise<StrippedPersonKeys | undefined> {
  const target = stagedPath({ livePath: live });
  mkdirSync(dirname(live), { recursive: true, mode: 0o700 });
  rmSync(target, { force: true });
  if (process.platform === "win32" && entry.keys === true && entry.kind !== "sqlite") {
    // Made private while empty; the bytes then go in as they are.
    await createWindowsConfigWriteOperations().writeNewFile(target, "");
    writeFileSync(target, readFileSync(join(folder, saved)), { flush: true });
  } else {
    copyStagedFile({ entry, live, saved }, folder, target);
  }
  if (entry.path === PERSON_CHECK_FILE_NAME) return stripPendingPersonKey(target);
  return undefined;
}

/** What the old release has to be able to read: a store's tables, a document's version, and Herdr's one setting that Cairn writes. */
async function formOf(file: StateFile): Promise<string> {
  const { entry, live } = file;
  if (entry.linked === true) return "";
  if (entry.kind === "sqlite") {
    try { return await withLiveStore(file, "", (database) => storeSchema(database, entry.name)); }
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

type Files = Readonly<{ back: readonly StateFile[]; extra: readonly StateFile[]; inPlace: readonly StateFile[]; missing: readonly string[]; reformed: readonly string[]; appeared: readonly string[] }>;
/** Written before the first change, so that a second run ends where the first one would have, and says the same. */
type Plan = Readonly<Record<"back" | "extra" | "inPlace", readonly Omit<StateFile, "entry">[]> & {
  tasks: Readonly<{ off: readonly string[]; gone: readonly string[]; put: readonly string[]; changed: readonly string[] }>;
  /** The release and the digests of all that goes back, as the restore found them. */
  from: string | null;
  found: Readonly<Record<string, readonly (string | null)[]>>;
  /** The staged inbox can differ from the backup after retention and notice reconciliation. */
  preparedInbox?: Readonly<{ live: string; sha256: string; damagedOriginal?: string }>;
  /** The tasks and variables that go back. */
  settings: readonly string[];
  lines: readonly string[];
  /** Where a file goes that somebody changed after an earlier run stopped. */
  kept?: Readonly<Record<string, string>>;
  completedLines?: readonly string[];
  /** `begun`: files may have changed. `files`: only the tasks and the commands are left, and Cairn may run again. */
  step?: "begun" | "files";
}>;

const isHostOnly = ({ after }: HostStateEntry): boolean => typeof after === "object" && after.hostOnly === true;
const names = (files: readonly StateFile[]): string[] => [...new Set(files.map(({ entry }) => entry.name))];

/** What goes back. Reads only. */
async function filesToRestore(set: SavedSet, folder: string): Promise<Files> {
  const saved = savedFiles(set), missing = missingFiles(set);
  const stays = ({ entry }: StateFile): boolean => entry.after === "stays" || entry.name === "fleet-registry";
  const present = saved.filter(({ live }) => existsSync(live));
  const held = new Set(hostStateFiles(set.paths).map(({ entry }) => entry.name));
  const changed: StateFile[] = [];
  for (const file of present) {
    if (file.entry.name === "fleet-registry" && !sameMachines(file.live, join(folder, file.saved))) changed.push(file);
    else if (file.entry.restoreMissingOnly !== true && (stays(file) || file.entry.inPlace === true) && await formOf(file) !== await formOf({ ...file, live: join(folder, file.saved) })) changed.push(file);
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

/** Everything the restore needs free, asked before its first change. Returns what it says about damaged stores. */
async function checkFree(set: SavedSet, files: Files, { system, renamer = nodeRevocationStateFilesystem }: Host): Promise<string[]> {
  const damaged: string[] = [];
  const problem = set.release === null || system === undefined || system.readRelease() === set.release ? undefined : system.releaseProblem(set.release);
  if (problem !== undefined) throw new Error(problem);
  const stores = hostStateFiles(set.paths).filter(({ entry }) => entry.kind === "sqlite" && entry.inPlace !== true);
  for (const file of [...stores, ...files.inPlace]) {
    const problem = await checkClosed(file);
    if (problem !== undefined) damaged.push(`${file.entry.name}: ${problem}`);
  }
  for (const { entry, live } of [...files.back, ...files.extra].filter((file) => existsSync(file.live))) {
    // Windows lets a file move onto itself exactly when it can also move aside.
    try { await renamer.renameTemporaryDocument(live, live); }
    catch (error) { throw new Error(`${entry.name} is held by another program.`, { cause: error }); }
  }
  return damaged;
}

function unlistedLine(set: SavedSet): string[] {
  let now: SavedSet["unlisted"];
  try { now = unlistedNow(set.paths); }
  catch (error) { return [`Cairn's folders cannot be searched for files that are not on its list: ${(error as Error).message}`]; }
  const said = set.unlisted.map(({ path, bytes, modifiedAt }) => {
    const live = now.find((each) => each.path === path);
    return `${path} (${live === undefined ? "gone" : live.bytes === bytes && live.modifiedAt === modifiedAt ? "unchanged" : "changed"})`;
  });
  said.push(...now.filter(({ path }) => !set.unlisted.some((each) => each.path === path)).map(({ path }) => `${path} (new)`));
  return said.length === 0 ? [] : [`Not on Cairn's list, not put back: ${said.join(", ")}`];
}

const unreadLines = (unread: readonly Unread[]): string[] => unread.map(({ agent, reason }) => `${agent}'s MCP servers cannot be read (${reason}).`);

/** What the saved set cannot repair or prove. */
async function unfinishedLines(set: SavedSet, folder: string, system: HostSystem | undefined): Promise<string[]> {
  const lines = set.files.some((file) => file.sha256 === null) ? ["Sent images were not checked. They have no checksum."] : [];
  if (system === undefined) return lines;
  const now = await system.registeredAgents();
  lines.push(...unreadLines(now.unread));
  lines.push(...set.registered.filter((name) => !now.found.includes(name) && !now.unread.some(({ agent }) => agent === name)).map((agent) => `Cairn's MCP server is gone from ${agent}. Run cairn setup to add it.`));
  const record = set.files.find(({ saved }) => entryOf(saved)?.name === "install-record");
  const intended = record === undefined ? undefined : (JSON.parse(readFileSync(join(folder, record.saved), "utf8")) as { releaseLink?: { intended?: string | null } }).releaseLink?.intended;
  if (typeof intended === "string" && intended !== set.release) lines.push(`An install of ${basename(intended)} had not finished before the save.`);
  return lines;
}

/** Names the agents whose start the saved lane store does not know. The update starts one itself to try the new release. */
async function startedSince(set: SavedSet, folder: string): Promise<string[]> {
  const saved = set.files.map((file) => ({ ...file, entry: entryOf(file.saved)! })).find(({ entry }) => entry.name === "lane-attempts");
  if (saved === undefined || !existsSync(saved.live)) return [];
  try {
    const names = await withLiveStore(saved, "", (store) => {
      store.prepare("ATTACH DATABASE ? AS saved").run(existingDatabaseUri(join(folder, saved.saved), "ro"));
      return store.prepare("SELECT name FROM main.launches WHERE phase <> 'ended' AND name <> ? AND id NOT IN (SELECT id FROM saved.launches) ORDER BY rowid").all(LANE_CANARY_NAME);
    });
    return names.length === 0 ? [] : [`Started after the save: ${names.map(({ name }) => String(name)).join(", ")}. Their model and effort are no longer known.`];
  } catch (error) { return [`Agents that started after the save are not known: ${(error as Error).message}`]; }
}

async function planTasks(set: SavedSet, { system }: Host, lines: string[]): Promise<Plan["tasks"]> {
  if (system === undefined) return { off: [], gone: [], put: [], changed: [] };
  let added: string[] = [];
  try { added = recordedTasks(set.paths).map(({ name }) => name); }
  catch (error) { lines.push(`The update's install record cannot be read (${(error as Error).name}). Tasks it added stay.`); }
  const names = [...new Set([...Object.keys(set.tasks), ...added])];
  let now: Awaited<ReturnType<HostSystem["readTasks"]>>;
  try { now = await system.readTasks(names); }
  catch (first) {
    try { now = await system.readTasks(names); }
    catch (error) { throw new AggregateError([first, error], "Could not read the scheduled tasks twice.", { cause: error }); }
  }
  const gone = Object.keys(now).filter((name) => set.tasks[name] === undefined);
  const changed = Object.keys(set.tasks).filter((name) => now[name] !== set.tasks[name]);
  // Agents live in Herdr, and it writes nothing of Cairn's: its task stays on.
  return { gone, changed, off: Object.keys(now).filter((name) => !gone.includes(name) && !isHerdrService(name)),
    put: Object.keys(set.tasks).filter((name) => changed.includes(name) || !isHerdrService(name)) };
}

const both = (one: readonly string[], other: readonly string[]): string[] => [...new Set([...one, ...other])];

/** What goes back now, with every line that is not about a file. */
async function lookAround(set: SavedSet, folder: string, host: Host, earlier: Plan | undefined) {
  const { system } = host, files = await filesToRestore(set, folder), notes = await checkFree(set, files, host);
  const now = await planTasks(set, host, notes), started = await startedSince(set, folder);
  // An earlier run may have switched tasks off or removed them already. Herdr's stays on, so a change there is somebody's.
  const tasks = earlier === undefined ? now : { changed: both(earlier.tasks.changed, now.changed.filter(isHerdrService)),
    gone: both(earlier.tasks.gone, now.gone), off: both(earlier.tasks.off, now.off), put: both(earlier.tasks.put, now.put) };
  const variables = system === undefined ? {} : await readVariables(system);
  const settings = [...tasks.changed, ...tasks.gone, ...Object.keys(set.variables).filter((name) => system !== undefined && variables[name] !== set.variables[name])];
  notes.push(...files.appeared.length > 0 ? [`Came after the save, not removed: ${files.appeared.join(", ")}.`] : [], ...started, ...unlistedLine(set), ...await unfinishedLines(set, folder, system));
  return { files, tasks, settings, notes };
}

type Moved = Pick<Files, "back" | "extra" | "inPlace">;

const movedLines = ({ back, extra, inPlace }: Moved, settings: readonly string[]): string[] => [
  ...inPlace.map(({ entry }) => `Put back ${entry.name}.`),
  ...back.length > 0 ? [`Put back: ${names(back).join(", ")}.`] : [],
  ...settings.length > 0 ? [`Tasks and settings put back: ${settings.join(", ")}.`] : [],
  ...extra.length > 0 ? [`Removed what the update added: ${names(extra).join(", ")}.`] : [],
];

/** Every file that the plan moves has its digest here, or a later run could not tell that somebody changed it. */
function planFor(set: SavedSet, system: HostSystem | undefined, { back, extra, inPlace }: Moved, tasks: Plan["tasks"], settings: readonly string[], lines: readonly string[]): Plan {
  const compared = set.files.map((file) => ({ ...file, entry: entryOf(file.saved)! })).filter(({ entry }) => entry.after !== "stays" && entry.after !== "kept" && entry.inPlace !== true);
  const plain = (each: readonly StateFile[]) => each.map(({ live, saved }) => ({ live, saved }));
  const herdr = tasks.changed.some(isHerdrService) || back.some(({ entry, live }) => entry.name === "service-launchers" && isHerdrService(parse(live).name));
  return {
    back: plain(back), extra: plain(extra), inPlace: plain(inPlace), tasks, settings, from: system?.readRelease() ?? null,
    found: Object.fromEntries([...compared, ...back, ...extra].filter(({ entry }) => !isHostOnly(entry)).map(({ live }) => [live, digests(live)])),
    lines: [...new Set([...lines.filter((line) => line !== HERDR_WENT_BACK), ...herdr ? [HERDR_WENT_BACK] : []])],
  };
}

async function planRestore(set: SavedSet, folder: string, host: Host, earlier: Plan | undefined): Promise<Plan> {
  const { files, tasks, settings, notes } = await lookAround(set, folder, host, earlier);
  const originals = new Map(set.files.map(({ live, liveDigests }) => [live, liveDigests]));
  const kept = set.forUpdate !== true ? {} : Object.fromEntries([...files.back, ...files.extra, ...files.inPlace]
    .filter(({ entry, live }) => entry.kind === "sqlite" && existsSync(live) && JSON.stringify(originals.get(live)) !== JSON.stringify(storeDigests(live)))
    .map(({ live }) => [live, nextKeptPath(live)]));
  return { ...planFor(set, host.system, files, tasks, settings, [
    ...files.missing.map((name) => `${name} was missing. The saved one is used.`),
    ...files.reformed.map((name) => `${name} went back. The update changed its form.`), ...movedLines(files, settings), ...notes,
  ]), kept };
}

/** A file and its side files, null for one that is not there. */
const digests = (live: string): (string | null)[] => ["", ...SIDE_SUFFIXES].map((side) => existsSync(live + side) ? sha256(live + side) : null);

const storeDigests = (live: string): (string | null)[] => ["", ...SIDE_SUFFIXES.filter((side) => side !== "-shm")]
  .map((side) => existsSync(live + side) ? sha256(live + side) : null);

const savedDigest = (set: SavedSet, live: string, folder: string): string | undefined => {
  const file = set.files.find((each) => each.live === live);
  return file === undefined ? undefined : file.sha256 ?? sha256(join(folder, file.saved));
};

/** The files that are neither as the stopped restore found them nor as it puts them back: somebody else was here since. */
function changedSinceStop(set: SavedSet, { back, extra, found, preparedInbox }: Pick<Plan, "back" | "extra" | "found" | "preparedInbox">, folder: string): string[] {
  const moves = new Map(planned([...back, ...extra]).map(({ live, entry }) => [live, entry]));
  return Object.entries(found).filter(([live, before]) => {
    if (moves.get(live)?.restoreMissingOnly === true) return false;
    // Only a file that this restore moves can be missing because of the stop.
    if (!moves.has(live) && before[0] !== null && !existsSync(live)) return true;
    const saved = savedDigest(set, live, folder);
    const prepared = preparedInbox?.live === live ? preparedInbox.sha256 : undefined;
    return digests(live).some((now, part) => now !== null && now !== before[part] && !(part === 0 && (now === saved || now === prepared)));
  }).map(([live]) => live);
}

const otherRelease = (set: SavedSet, plan: Plan, system: HostSystem | undefined): boolean => {
  const release = system?.readRelease();
  return release !== undefined && release !== plan.from && release !== set.release;
};

const isCommand = ({ entry }: Pick<StateFile, "entry">): boolean => entry.root === "launcher" || entry.root === "commands";
const isRelease = (file: StateFile): boolean => isCommand(file) || file.entry.name === "service-launchers" || isHostOnly(file.entry);

/** Goes back without a look for a person's words in it, and is not as it was saved. */
function goesUnread(set: SavedSet, folder: string, file: StateFile): boolean {
  if (isRelease(file) || file.entry.kind === "sqlite" && file.entry.after === "refuses") return false;
  const saved = savedDigest(set, file.live, folder);
  return digests(file.live).some((now, part) => now !== null && (part > 0 || now !== saved));
}

type Picture = Readonly<{ from: string; to: string }>;
const picturesFolder = (own: string): string => `${own}.sent-images`;

function nextKeptPath(live: string): string {
  let number = 1;
  for (;;) {
    const path = `${live}.changed-${String(number)}`;
    if (["", ...SIDE_SUFFIXES].every((side) => !existsSync(path + side))) return path;
    number += 1;
  }
}

/**
 * The pictures of what was entered after the save. The next start deletes each one that the store it opens does not name,
 * so a store that is kept takes its own along. The asks code looks for them under this name.
 */
function picturesSince(set: SavedSet, kept: Readonly<Record<string, string>>): Picture[] {
  const { fleetStatePath } = set.paths, known = new Set(set.files.map(({ live }) => live));
  return hostStateFiles(set.paths).filter(({ entry, live }) => entry.name === "images" && !known.has(live)).flatMap(({ live }) => {
    const path = relative(picturesFolder(fleetStatePath), live), store = dirname(path) === "ask-answers" ? "operator-asks" : "sender-identity";
    const own = kept[normalize(hostStatePath("fleet", fleetStatePath, HOST_STATE.find(({ name }) => name === store)!.path))];
    return own === undefined ? [] : [{ from: live, to: join(picturesFolder(own), path) }];
  });
}

/** Whole under its name or not there, so a second run can go on. */
function linkOrCopy({ from, to }: Picture): void {
  if (existsSync(to)) return;
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  try { linkSync(from, to); }
  catch (unlinked) {
    // Another disk, or one without links.
    try {
      copyFileSync(from, stagedPath({ livePath: to }));
      renameSync(stagedPath({ livePath: to }), to);
    } catch (error) { throw new Error(`${from} cannot be kept: ${(error as Error).message} (${(unlinked as Error).message})`, { cause: error }); }
  }
}

const NOTHING_YET: Omit<Plan, "tasks" | "from"> = { back: [], extra: [], inPlace: [], settings: [], lines: [], found: {} };

/** The plan over what was changed since the save, or since `stopped`. Such a file moves beside, under a name of its own. */
async function planOver(set: SavedSet, folder: string, host: Host, stopped: Plan | undefined, since: ReadonlySet<string>): Promise<Plan> {
  const now = await lookAround(set, folder, host, stopped), earlier = stopped ?? NOTHING_YET;
  const merged = (one: Plan["back"], other: readonly StateFile[]): StateFile[] => [...new Map([...planned(one), ...other].map((file) => [file.live, file])).values()];
  const all = { back: merged(earlier.back, now.files.back), extra: merged(earlier.extra, now.files.extra), inPlace: merged(earlier.inPlace, now.files.inPlace) };
  const before = new Set([...earlier.back, ...earlier.extra, ...earlier.inPlace].map(({ live }) => live)), named = new Set<string>();
  // A file that the first run did not know came since.
  const found = { ...Object.fromEntries([...all.back, ...all.extra].filter(({ entry }) => !isHostOnly(entry)).map(({ live }) => [live, [null, null, null, null]])), ...earlier.found };
  const kept = new Map(Object.entries(earlier.kept ?? {})), lines = [...earlier.lines];
  const originals = new Map(set.files.map(({ live, liveDigests }) => [live, liveDigests?.[0]]));
  // A migrated store can match the saved contents while holding different bytes; its bytes are still kept beside.
  const migrated = [...all.back, ...all.extra].filter(({ entry, live }) => {
    if (entry.kind !== "sqlite" || !existsSync(live)) return false;
    const now = sha256(live);
    return now !== savedDigest(set, live, folder) && now !== originals.get(live);
  }).map(({ live }) => live);
  const changed = new Set([...stopped?.step === undefined ? since : changedSinceStop(set, { ...stopped, found }, folder),
    ...migrated, ...[...all.back, ...all.extra].filter((file) => !kept.has(file.live) && goesUnread(set, folder, file)).map(({ live }) => live)]);
  const keep = (live: string): void => {
    named.add(live);
    const own = nextKeptPath(live);
    kept.set(live, own);
    lines.push(`${live} was changed since. It is kept as ${own}`);
  };
  if (stopped !== undefined && otherRelease(set, stopped, host.system)) lines.push("The current release was changed since. The saved one is back.");
  for (const { live, entry } of [...all.back, ...all.extra]) {
    const there = ["", ...SIDE_SUFFIXES].some((side) => existsSync(live + side));
    if (entry.restoreMissingOnly === true) continue;
    if (there ? !changed.has(live) : before.has(live) || isHostOnly(entry)) continue;
    if (there) keep(live);
    else {
      named.add(live);
      lines.push(`${live} was deleted since. The saved one is back.`);
    }
  }
  now.files.inPlace.filter(({ live }) => !kept.has(live)).forEach(({ live }) => { keep(live); });
  const pictures = picturesSince(set, Object.fromEntries(kept));
  lines.push(...[...kept.values()].map(picturesFolder).filter((own) => pictures.some(({ to }) => to.startsWith(own))).map((own) => `Pictures from after the save are kept in ${own}`));
  const moved = new Set([...all.back, ...all.extra].map(({ live }) => live));
  lines.push(...[...since].filter((live) => !moved.has(live)).map((live) => `${live} came after the save. It stays.`));
  const fresh = (files: readonly StateFile[]): StateFile[] => files.filter(({ live }) => !before.has(live) && !named.has(live));
  lines.push(...movedLines({ back: fresh(all.back), extra: fresh(all.extra), inPlace: fresh(all.inPlace) }, now.settings.filter((name) => !earlier.settings.includes(name))), ...now.notes);
  const preparedInbox = earlier.preparedInbox;
  return { ...planFor(set, host.system, all, now.tasks, both(earlier.settings, now.settings), lines),
    ...(preparedInbox !== undefined && !changed.has(preparedInbox.live) ? { preparedInbox } : {}),
    kept: Object.fromEntries(kept), step: "begun" };
}

/** Names every program of Cairn's tasks that still runs and could write what goes back. Agents live in Herdr's. */
async function stillRunning({ system, output }: Host, tasks: readonly string[]): Promise<boolean> {
  const running = system === undefined ? [] : await system.running(tasks.filter((name) => !isHerdrService(name)));
  if (running.length > 0) output.warn(`Still running: ${running.join(", ")}. Stop ${running.length === 1 ? "it" : "them"} first. Nothing was changed.`);
  return running.length > 0;
}

async function savePlan(folder: string, plan: Plan): Promise<Plan> {
  await writeConfigFileAtomically(join(folder, PLAN_FILE), JSON.stringify(plan), { replaceExisting: true, flushFolder: true });
  return plan;
}

const planned = (files: Plan["back"]): StateFile[] => files.map((file) => ({ ...file, entry: entryOf(file.saved)! }));

/** A file that somebody changed goes to its `own` name once; what is there afterwards is this restore's. */
async function moveAside(live: string, own: string | undefined, renamer: Renamer): Promise<void> {
  for (const side of ["", ...SIDE_SUFFIXES].filter((each) => existsSync(live + each))) {
    await renamer.renameTemporaryDocument(live + side, own === undefined || existsSync(own + side) ? live + side + ORIGINAL_SUFFIX : own + side);
  }
}

function removeStrippedLatches(live: string, stripped: StrippedPersonKeys, restored: boolean): void {
  if (!restored && (lstatSync(live, { throwIfNoEntry: false })?.isFile() !== true || readFileSync(live, "utf8") !== stripped.text)) return;
  for (const [name, originalDeadline] of stripped.latches) {
    const path = join(dirname(live), name);
    if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) continue;
    const text = readFileSync(path, "utf8");
    const deadline = Number(text);
    if (!/^\d+$/u.test(text) || !Number.isSafeInteger(deadline) || deadline !== originalDeadline || deadline <= Date.now()) continue;
    rmSync(path);
  }
}

/** Programs that use this file hold it open, so it is copied. One that SQLite cannot open is copied as it is. */
async function copyBeside(file: StateFile, own: string): Promise<void> {
  if (existsSync(own)) return;
  const copy = stagedPath({ livePath: file.live });
  rmSync(copy, { force: true });
  if (await checkClosed(file) === undefined) await withLiveStore(file, "", (store) => backup(store, copy));
  else for (const side of ["-wal", "-journal", ""]) if (existsSync(file.live + side)) copyFileSync(file.live + side, side === "" ? copy : own + side);
  renameSync(copy, own);
}

async function putSettingsBack(set: SavedSet, system: HostSystem): Promise<void> {
  const variables = await readVariables(system);
  for (const [name, value] of Object.entries(set.variables)) {
    if (variables[name] !== value) await system.variable(name, value === null ? { action: "delete" } : { action: "set", value });
  }
  if (set.release !== null && system.readRelease() !== set.release) await system.switchRelease(set.release);
}

function putMissingFile(live: string, output: Output): boolean {
  const staged = stagedPath({ livePath: live });
  try {
    linkSync(staged, live);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      removeLeftover(staged, output);
      return false;
    }
    if (code !== "EXDEV" && code !== "EPERM" && code !== "ENOTSUP") throw error;
    // The restore holds the sidecar locks. Use the complete staged file and check for a live entry before renaming.
    if (lstatSync(live, { throwIfNoEntry: false }) !== undefined) {
      removeLeftover(staged, output);
      return false;
    }
    renameSync(staged, live);
    return true;
  }
  removeLeftover(staged, output);
  return true;
}

function missingOnlyLines(plan: Plan, kept: readonly StateFile[]): readonly string[] {
  const keptNames = new Set(names(kept));
  const prefix = "Put back: ";
  const lines = plan.lines.flatMap(line => {
    if (line.startsWith(prefix)) {
      const restored = line.slice(prefix.length, -1).split(", ").filter(name => !keptNames.has(name));
      return restored.length > 0 ? [`${prefix}${restored.join(", ")}.`] : [];
    }
    return kept.some(({ entry }) => line === `${entry.name} was missing. The saved one is used.`) ? [] : [line];
  });
  return [...lines, ...kept.map(({ live }) => `Kept existing ${live}.`)];
}

type PriorInbox = Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "read"; notices: InboxNoticeSnapshot }>
  | Readonly<{ kind: "damaged"; source: string; detail: string }>;

async function readPriorInbox(inbox: StateFile, kept: string | undefined): Promise<PriorInbox> {
  const source = [inbox.live, inbox.live + ORIGINAL_SUFFIX, kept].find(path => path !== undefined && existsSync(path));
  if (source === undefined) return { kind: "missing" };
  try {
    const notices = await withLiveStore({ ...inbox, live: source }, ALONE, readInboxNoticeSnapshot);
    return { kind: "read", notices };
  } catch (error) {
    if (error instanceof StoreBusyError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    return { kind: "damaged", source, detail };
  }
}

function matchesPreparedInbox(path: string, expected: string | undefined): boolean {
  return expected !== undefined && existsSync(path) && sha256(path) === expected
    && SIDE_SUFFIXES.every(side => !existsSync(path + side));
}

function installedPreparedInbox(live: string, expected: string | undefined): boolean {
  return matchesPreparedInbox(live, expected) && !existsSync(stagedPath({ livePath: live }));
}

async function prepareInboxPlan(inbox: StateFile, plan: Plan, folder: string): Promise<Plan> {
  const target = stagedPath({ livePath: inbox.live });
  mkdirSync(dirname(inbox.live), { recursive: true, mode: 0o700 });
  for (const side of SIDE_SUFFIXES) rmSync(target + side, { force: true });
  rmSync(target, { force: true });
  copyStagedFile(inbox, folder, target);
  const live = inbox.live;
  const prior = await readPriorInbox(inbox, plan.kept?.[live]);
  prepareRestoredInbox(target, prior.kind === "read" ? prior.notices : undefined);
  const preparedInbox = { live, sha256: sha256(target) };
  if (prior.kind !== "damaged") return { ...plan, preparedInbox };
  const { source, detail } = prior;
  const lines = [...plan.lines, `Could not carry over live inbox notices and completion marks from ${source} (${detail}).`];
  if (source === plan.kept?.[live]) return { ...plan, lines, preparedInbox };
  const existing = plan.kept?.[live];
  const own = existing !== undefined && ["", ...SIDE_SUFFIXES].every(side => !existsSync(existing + side))
    ? existing : nextKeptPath(live);
  if (own !== existing) lines.push(`${source} is kept as ${own}`);
  return source === live ? { ...plan, lines, preparedInbox, kept: { ...plan.kept, [live]: own } }
    : { ...plan, lines, preparedInbox: { ...preparedInbox, damagedOriginal: own } };
}

function inboxAlreadyPrepared(live: string, plan: Plan): boolean {
  if (plan.preparedInbox?.live !== live) return false;
  const { sha256: expected } = plan.preparedInbox;
  return matchesPreparedInbox(stagedPath({ livePath: live }), expected) || installedPreparedInbox(live, expected);
}

async function restoreInPlace(files: readonly StateFile[], folder: string, kept: Plan["kept"]): Promise<void> {
  for (const file of files) {
    const { live, saved } = file, own = kept?.[live];
    if (own !== undefined) await copyBeside(file, own);
    // The same file, whose identity its users have pinned.
    const source = new DatabaseSync(join(folder, saved), { readOnly: true });
    try { await backup(source, live); } finally { source.close(); }
  }
}

async function keepDamagedOriginal(prepared: Plan["preparedInbox"], renamer: Renamer): Promise<void> {
  if (prepared?.damagedOriginal === undefined) return;
  const { live, damagedOriginal: own } = prepared;
  for (const side of ["", ...SIDE_SUFFIXES]) {
    const original = live + side + ORIGINAL_SUFFIX;
    if (existsSync(original) && !existsSync(own + side)) await renamer.renameTemporaryDocument(original, own + side);
  }
}

function putMissingState(file: StateFile, output: Output, stripped: StrippedPersonKeys | undefined): boolean {
  const restored = putMissingFile(file.live, output);
  if (stripped !== undefined) removeStrippedLatches(file.live, stripped, restored);
  return restored;
}

async function putBack(set: SavedSet, plan: Plan, folder: string, { system, output, renamer = nodeRevocationStateFilesystem }: Host): Promise<Plan> {
  const back = planned(plan.back).filter((file) => !isCommand(file)), extra = planned(plan.extra).filter((file) => !isCommand(file));
  picturesSince(set, plan.kept ?? {}).forEach(linkOrCopy);
  const stripped = new Map<string, StrippedPersonKeys>();
  for (const file of back.filter(each => each.entry.name !== "director-inbox")) {
    const personKeys = await stage(file, folder);
    if (personKeys !== undefined) stripped.set(file.live, personKeys);
  }
  const prepared = plan.preparedInbox;
  await keepDamagedOriginal(prepared, renamer);
  const kept: StateFile[] = [];
  // Aside first, because a program that runs can be moved but not replaced. Nothing is undone after a stop: the next run goes on.
  for (const file of [...back, ...extra]) {
    if (file.live === prepared?.live && installedPreparedInbox(file.live, prepared.sha256)) continue;
    if (file.entry.restoreMissingOnly === true) {
      if (back.includes(file) && !putMissingState(file, output, stripped.get(file.live))) kept.push(file);
      continue;
    }
    await moveAside(file.live, plan.kept?.[file.live], renamer);
    if (back.includes(file)) await renamer.renameTemporaryDocument(stagedPath({ livePath: file.live }), file.live);
  }
  await restoreInPlace(planned(plan.inPlace), folder, plan.kept);
  if (system !== undefined) await putSettingsBack(set, system);
  for (const { live } of [...back, ...extra]) for (const side of ["", ...SIDE_SUFFIXES]) removeLeftover(`${live}${side}${ORIGINAL_SUFFIX}`, output);
  return { ...plan, lines: kept.length > 0 ? missingOnlyLines(plan, kept) : plan.lines };
}

/** Last, and `cairn.mjs` last of all: the old release's command may not know this restore. Each is replaced in one step, so `cairn` always starts. */
async function putCommandsBack(plan: Plan, folder: string, { output, renamer = nodeRevocationStateFilesystem }: Host): Promise<void> {
  const [back, extra] = [planned(plan.back).filter(isCommand), planned(plan.extra).filter(isCommand)];
  const isLast = ({ live }: StateFile): number => Number(basename(live) === "cairn.mjs");
  for (const file of [...extra, ...back].sort((one, other) => isLast(one) - isLast(other))) {
    const own = plan.kept?.[file.live];
    if (own !== undefined && !existsSync(own) && existsSync(file.live)) linkSync(file.live, own);
    if (back.includes(file)) {
      await stage(file, folder);
      await renamer.renameTemporaryDocument(stagedPath({ livePath: file.live }), file.live);
    } else if (existsSync(file.live)) {
      await renamer.renameTemporaryDocument(file.live, file.live + ORIGINAL_SUFFIX);
      removeLeftover(file.live + ORIGINAL_SUFFIX, output);
    }
  }
}

/** The restore registers the tasks as they were at the save and starts none, so the person has to know. */
async function startLines(set: SavedSet, { put }: Plan["tasks"], system: HostSystem | undefined): Promise<string[]> {
  const ours = put.filter((name) => !isHerdrService(name)), running = await system?.running(ours) ?? ours, idle = ours.filter((name) => !running.includes(name));
  if (idle.length === 0) return [];
  const off = idle.filter((name) => /<Settings>(?:(?!<\/Settings>)[\s\S])*<Enabled>false<\/Enabled>/u.test(set.tasks[name]!));
  const each = "ForEach-Object { Enable-ScheduledTask -TaskPath '\\' -TaskName $_; Start-ScheduledTask -TaskPath '\\' -TaskName $_ }";
  return [...off.length > 0 ? [`Switched off at the save, and still off: ${off.join(", ")}.`] : [],
    `${idle.length === ours.length ? "Cairn is" : `${idle.join(", ")} ${idle.length === 1 ? "is" : "are"}`} not started. In PowerShell: ${idle.map((name) => `'${name}'`).join(", ")} | ${each}`];
}

type InTheWay = Readonly<{ since: ReadonlySet<string>; goOver?: true; refusal?: Readonly<{ code: number; says: readonly string[]; wayOn?: string }> }>;

/** What was changed since the save, or since the earlier run stopped. Only the options go over it, and never over what cannot be compared. */
async function inTheWay(set: SavedSet, folder: string, system: HostSystem | undefined, earlier: Plan | undefined, replaceChanged: boolean, fromUpdateHold = false): Promise<InTheWay> {
  // A plan with no step stopped before its begun step was saved, so --from-update-hold may not treat it as a first run.
  if (earlier === undefined || earlier.step === undefined && !fromUpdateHold) {
    const { files, lines, unclear } = await changesSince(set, folder);
    // A held candidate may have opened its stores before rollback, so its first-run changes may go over; nothing unclear may.
    // A changed fleet registry may not: restoring the saved list could let a removed machine connect again.
    const fleetChanged = lines.some((line) => line.startsWith("Restore blocked by changes in fleet-registry"));
    if (unclear.length === 0 && !(fromUpdateHold && fleetChanged) && (lines.length === 0 || replaceChanged || fromUpdateHold)) {
      return { since: files, ...(replaceChanged || fromUpdateHold && lines.length > 0 ? { goOver: true as const } : {}) };
    }
    const says = [...lines, ...missingFiles(set).map(({ live }) => `${live} was deleted since. The saved one would come back.`), ...unclear];
    return { since: files, refusal: unclear.length === 0 ? { code: RESTORE_CHANGED_EXIT_CODE, says }
      : { code: RESTORE_REFUSED_EXIT_CODE, says, wayOn: `Stop every program that uses it and run this again. If it stays, get help, and delete neither that file nor "${folder}".` } };
  }
  const since = new Set<string>();
  // Both options with a plan that never began: the first-run guards for unclear stores and the fleet registry still apply.
  if (replaceChanged && earlier.step === undefined) return inTheWay(set, folder, system, undefined, replaceChanged, fromUpdateHold);
  if (replaceChanged) return { since, goOver: true };
  const changed = [...otherRelease(set, earlier, system) ? ["the current release"] : [], ...changedSinceStop(set, earlier, folder)];
  return changed.length === 0 ? { since } : { since, refusal: { code: RESTORE_INTERRUPTED_CHANGED_EXIT_CODE, says: [`Changed since this restore stopped: ${changed.join(", ")}`] } };
}

function completedRestore(donePath: string, output: Output): number | undefined {
  if (!existsSync(donePath)) return undefined;
  let lines: readonly string[];
  try {
    const done = JSON.parse(readFileSync(donePath, "utf8")) as Partial<Plan> | null;
    if (done?.step !== "files" || !Array.isArray(done.completedLines) || done.completedLines.some((line: unknown) => typeof line !== "string")) throw new Error("invalid result");
    lines = done.completedLines;
  } catch (error) {
    output.warn(`The restore result cannot be read (${(error as Error).name}): ${donePath}`);
    return RESTORE_REFUSED_EXIT_CODE;
  }
  output.print("This restore is already done.");
  lines.forEach(output.print);
  return 0;
}

/** With `replaceChanged`, it goes on over what somebody changed since the save, or since it stopped, and keeps that beside. */
export async function restoreHostState(host: Host, folder: string, replaceChanged = false, fromUpdateHold = false): Promise<number> {
  const { system, output } = host, planPath = join(folder, PLAN_FILE), again = `${host.program} host-state restore "${folder}"`;
  const donePath = join(folder, RESTORE_DONE_FILE), completed = completedRestore(donePath, output);
  if (completed !== undefined) return completed;
  const earlier = existsSync(planPath) ? JSON.parse(readFileSync(planPath, "utf8")) as Plan : undefined;
  let tasks: "may be off" | "are off" | "are registered again" | undefined, wayOn = `Run it again: ${again}${replaceChanged ? " --replace-changed" : ""}${fromUpdateHold ? " --from-update-hold" : ""}`;
  const over = `To put the saved files back and keep the changed ones beside them, where Cairn does not read them, run: ${again} --replace-changed`;
  // A refusal of a first run has a way on; its other failures say all there is.
  let hasWay = earlier !== undefined;
  const complete = (lines: readonly string[]): number => {
    renameSync(planPath, donePath);
    lines.forEach(output.print);
    return 0;
  };
  const finish = async (plan: Plan, set: SavedSet): Promise<number> => {
    tasks = "may be off";
    // An install that stopped in its own switch can leave no link at all.
    if (system !== undefined && set.release !== null && system.readRelease() === undefined) await system.switchRelease(set.release);
    if (set.forUpdate === true) await putCommandsBack(plan, folder, host);
    await system?.putTasks(Object.fromEntries(plan.tasks.put.map((name) => [name, set.tasks[name]!])), [], []);
    tasks = "are registered again";
    if (set.forUpdate !== true) {
      await putCommandsBack(plan, folder, host);
      [...plan.lines, ...await startLines(set, plan.tasks, system)].forEach(output.print);
      rmSync(planPath);
      return 0;
    }
    const kept = Object.values(plan.kept ?? {}).flatMap((own) => ["", ...SIDE_SUFFIXES].map((side) => own + side).filter(existsSync));
    const lines = [...plan.lines, ...kept.length === 0 ? [] : [`Kept beside the restored files: ${kept.join(", ")}.`], ...await startLines(set, plan.tasks, system)];
    await savePlan(folder, { ...plan, completedLines: lines });
    return complete(lines);
  };
  const restore = async (): Promise<number> => {
    const set = readSet(folder, host.machine);
    if (typeof set === "string") {
      output.warn(set);
      wayOn = `Keep "${folder}" as it is and get help.`;
      return RESTORE_REFUSED_EXIT_CODE;
    }
    if (earlier?.step === "files") {
      const release = system?.readRelease();
      if (release === undefined || set.release === null || release === set.release) {
        return earlier.completedLines === undefined ? finish(earlier, set) : complete(earlier.completedLines);
      }
      output.warn(`${basename(release)} was installed after this restore, and it counts.`);
      wayOn = `If Cairn is off, run that install again. Then delete "${planPath}"`;
      return RESTORE_INTERRUPTED_CHANGED_EXIT_CODE;
    }
    return whileSidecarStopped(set.paths.fleetStatePath, output, async () => {
      if (earlier !== undefined && await stillRunning(host, [...earlier.tasks.off, ...earlier.tasks.gone])) return 1;
      const { since, goOver, refusal } = await inTheWay(set, folder, system, earlier, replaceChanged, fromUpdateHold);
      if (refusal !== undefined) {
        refusal.says.forEach(output.warn);
        wayOn = refusal.wayOn ?? over;
        hasWay = true;
        return refusal.code;
      }
      const plan = goOver === true ? await planOver(set, folder, host, earlier, since) : earlier?.step === undefined ? await planRestore(set, folder, host, earlier) : earlier;
      if (plan !== earlier && await stillRunning(host, [...plan.tasks.off, ...plan.tasks.gone])) return 1;
      await savePlan(folder, plan);
      tasks = "may be off";
      await system?.putTasks({}, plan.tasks.gone, plan.tasks.off);
      tasks = "are off";
      const inbox = planned(plan.back).find(file => file.entry.name === "director-inbox" && !inboxAlreadyPrepared(file.live, plan));
      const prepared = inbox === undefined ? plan : await prepareInboxPlan(inbox, plan, folder);
      const begun = { ...prepared, step: "begun" } as const;
      await savePlan(folder, begun);
      const restored = await putBack(set, begun, folder, host);
      return finish(await savePlan(folder, { ...restored, step: "files" }), set);
    });
  };
  let code = 1;
  try { code = await restore(); }
  catch (error) {
    if (tasks === undefined && earlier === undefined) throw error;
    output.warn(`${tasks === undefined ? "" : "The restore stopped halfway: "}${error instanceof Error ? error.message : String(error)}`);
  }
  if (code === 0) return 0;
  if (tasks !== undefined) output.warn(`Cairn's tasks ${tasks}.`);
  else if (earlier !== undefined) output.warn("An earlier run of this restore stopped. Nothing more was changed, and Cairn's tasks may be off.");
  else if (hasWay) output.warn(`Nothing was changed.${code === RESTORE_CHANGED_EXIT_CODE ? " To stay on this release, start Cairn's tasks." : ""}`);
  if (tasks !== undefined || hasWay) output.warn(wayOn);
  return code;
}
