import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { MERGE_STOPS_SWITCH_TABLE } from "@cairn/contract/lifted-stops";
import { MERGE_READINESS_ANSWERS_TABLE } from "@cairn/contract/host-state-list";
import { DurableRevocationStore, existingDatabaseUri, nodeRevocationStateFilesystem, openAsks, openInbox, openOperatorRulings, reconcileAskImages, RevocationStateLockedError, TrackedWorkStore, trackedWorkHoldPath, trackedWorkStorePath, UNNAMED_STATE_HOLDER, upgradeLaneAttempts } from "@cairn/sidecar";
import { inOrder, LEAVE_OUT } from "./host-writes.ts";
import { tryTakeRunLock } from "./backup/run-lock.ts";

export type Output = Readonly<{ print: (line: string) => void; warn: (line: string) => void }>;
type Store = Readonly<{ name: "tracked-work" | "operator-asks" | "operator-rulings" | "director-inbox" | "lane-attempts"; livePath: string }>;
type Seen = Readonly<{ version: number; sha256: string }>;
type RestoreCopy = Readonly<{ backup: Seen; liveVersion?: number }>;
/** The sidecar's rename, which retries on Windows when a scanner briefly holds a file. */
export type Renamer = Readonly<{ renameTemporaryDocument: (from: string, to: string) => Promise<void> }>;
type Hold = Readonly<{ kind: "held"; release: () => Promise<void> | void }> | Readonly<{ kind: "busy"; holder: string }> | Readonly<{ kind: "failed"; message: string }>;

/** The sidecar opens its asks database at this path (compose.ts); the database carries no schema version. */
const operatorAsksPath = (fleetStatePath: string): string => `${fleetStatePath}.operator-asks`;
const operatorRulingsPath = (fleetStatePath: string): string => `${fleetStatePath}.operator-rulings`;
/** SQLite's side files; a leftover one would be replayed onto a restored file on its next open. */
export const SIDE_SUFFIXES = ["-journal", "-wal", "-shm"] as const;
export const stagedPath = (store: Readonly<{ livePath: string }>): string => `${store.livePath}.restore`;
export const ORIGINAL_SUFFIX = ".original";
export const RESTORE_CHANGED_EXIT_CODE = 2;
const [SQLITE_CORRUPT, SQLITE_NOTADB] = [11, 26];

export const TRACKED_WORK_REFRESH_EXCLUSIONS: Readonly<Record<string, string>> = Object.freeze({
  board_commits: "The same write keeps each new last commit of an open pull request. A restore puts back the backup's commits, and the next pass adds those that show again.",
  board_entries: "The host writes what the board would do next through saveBoardPass (tracked-work-store.ts) all the time. A restore puts back the backup's entries, and the next pass ends those that no longer hold.",
  board_orders: "The same write keeps the order of each project's ready tickets when it changes. A restore puts back the backup's orders, and the next pass adds the one in force.",
  board_recorded: "The same write keeps from when to when each project was looked at. A restore puts back the backup's times, and the next pass goes on from them or starts a new interval.",
  deploy_sources: "The host records when each project's release deploy source was enabled. A restore puts back the backup's times.",
  handled_releases: "The host records which published GitHub releases it has handled per repository. A restore puts back the backup's records.",
  keel_notices: "Refresh records which crew or director was told of each ready ticket and when, through KeelNotices (tracked-work-keel-notices.ts). A restore puts back the backup's times, so a crew can hear a notice again.",
  mirrors: "Each pass keeps here what it wrote to Linear (tracked-work-mirror.ts). A restore puts back the backup's rows, and the next pass reads Linear again and goes on.",
  notice_hours: "KeelNotices (tracked-work-keel-notices.ts) stores when it last typed a ticket notice to each crew and to the director. A restore puts back the backup's times, so a notice can come again within its hour.",
  observations: "Refresh rewrites evidence through #settle (tracked-work-refresh.ts) and commitRefresh (tracked-work-store.ts). The cache reset, clearMergeObservations (tracked-work-store.ts), clears re-fetchable merge evidence until the next read.",
  outside_tickets: "Refresh asks Linear again for the plan tickets that no tracked project holds in #askOutsideTickets (tracked-work-refresh.ts), and this table holds only those answers.",
  pr_check_episodes: "Refresh records check activity on each tracked pull request. A restore resumes from the episodes in the backup.",
  pr_check_wakes: "Refresh records pending check wakes with their PR status. A restore keeps the wakes in the backup.",
  ready_waits: "Refresh records when each ready ticket first had nobody on it through ReadyWaits (tracked-work-ready-waits.ts). A restore puts back the backup's times, and the next pass continues from them.",
  refresh_counter: "Refresh advances its sequence through #begin (tracked-work-refresh.ts) and beginRefresh (tracked-work-store.ts).",
  release_commits: "The host stores which commits each published GitHub release contains. A restore puts back the backup's release commits.",
  release_repositories: "The host tracks each repository's release base commit and latest release read state. A restore puts back the backup's release state.",
  required_checks: "Refresh asks GitHub again what each target branch requires in #readRequiredChecks (tracked-work-refresh.ts). A restore puts back the backup's lists, and the next pass goes on from them.",
  ticket_moves: "The host records merge status moves as it refreshes. A restore puts back the backup's records, and any new attempt checks the current Linear status and history first.",
  ticket_move_workflows: "The host records when it first reads an onMerge rule. A restore puts back the backup's first reads.",
  ticket_requirements: "Refresh asks Linear again for the ticket descriptions it judges in #askTicketRequirements (tracked-work-refresh.ts), and this table holds only those answers.",
  "tracked_initiatives.name": "Each initiative read sets the name through syncInitiative (tracked-work-store.ts).",
  "tracked_items.initiative_id": "Each initiative read groups the listed projects through syncInitiative (tracked-work-store.ts), and the next read groups them again.",
  "tracked_items.canonical_project_id": "The project read fills the cached Linear ID through #readMembership (tracked-work-refresh.ts) and commitRefresh (tracked-work-store.ts).",
});

/** Before this version a cleared group was how a project got tracked on its own, so a restore must not pass over it. */
const GROUP_IS_REFRESHED_FROM = 17;

function trackedWorkExclusions(liveVersion: number): Readonly<Record<string, string>> {
  if (liveVersion >= GROUP_IS_REFRESHED_FROM) return TRACKED_WORK_REFRESH_EXCLUSIONS;
  return Object.fromEntries(Object.entries(TRACKED_WORK_REFRESH_EXCLUSIONS).filter(([name]) => name !== "tracked_items.initiative_id"));
}

const OPERATOR_ASKS_EXCLUSIONS: Readonly<Record<string, string>> = Object.freeze({
  "answers.record.owner": "Opening an answer under the machine's new credential records it. The next opening records it again.",
  "answers.record.readAt": "Opening an answer stamps it. A restore puts back the older state, and the answer shows as unread again.",
  "answers.unread": "Opening an answer clears it. A restore puts back the older state, and the answer shows as unread again.",
  "ask_runs.record": "The host writes how a run went. A new run is a new row, which is compared.",
  design_decision_checks: "Only the host writes how a receipt's check went. A restore drops the results, and each entry shows as not checked yet.",
  transport_reports: "The sidecar records browser transport-drop reports by itself (transport-reports.ts). A restore puts back the backup's rows.",
  "update_runs.record": "The host writes how a machine's update went and which build the machine reports. A new update is a new row, which is compared.",
});

const DIRECTOR_INBOX_EXCLUSIONS: Readonly<Record<string, string>> = Object.freeze({
  host_notices: "The host records which reset notices it queued.",
  reset_notice_entries: "The host associates reset confirmations with their inbox entries.",
  inbox_notices: "The host keeps the latest completion per lane and notice kind.",
  sqlite_sequence: "SQLite assigns the next inbox sequence. Agents do not write it.",
  "entries.record.readAt": "Each read stamps the open entries. A restore puts back the older time, and the director is reminded again.",
  "entries.record.wakeProblem": "The host writes by itself why it could not wake the director (director-inbox-wake.ts).",
  "inbox_entries.read_at": "Reading stamps the date. A restore puts back the older time.",
  "inbox_entries.wake_problem": "The host records why a wake failed.",
});

/** What a start and each list of agents write into a lane's row (reservations.ts). Every other field counts, a new one too. */
const LANE_ATTEMPTS_EXCLUSIONS: Readonly<Record<string, string>> = Object.freeze({
  ...Object.fromEntries(["phase", "binding", "start", "position", "live", "launchOccurrence", "liveAt", "endedAt", "reply", "refusal", "failure", "cause", "paneGone", "fenced", "briefed"]
    .map((field) => [`lane_attempts.state.${field}`, "The next list of agents settles it again."])),
  seen_agents: "The host writes it alone: the next complete list of agents records them again, and a restore puts back the saved ends.",
});

const EXCLUSIONS: Readonly<Partial<Record<Store["name"], Readonly<Record<string, string>>>>> = {
  "operator-asks": OPERATOR_ASKS_EXCLUSIONS,
  "director-inbox": DIRECTOR_INBOX_EXCLUSIONS, "lane-attempts": LANE_ATTEMPTS_EXCLUSIONS,
};

function storesFor(fleetStatePath: string, includesRulings: boolean): readonly Store[] {
  return [
    { name: "tracked-work", livePath: trackedWorkStorePath(fleetStatePath) },
    { name: "operator-asks", livePath: operatorAsksPath(fleetStatePath) },
    ...(includesRulings ? [{ name: "operator-rulings", livePath: operatorRulingsPath(fleetStatePath) } as const] : []),
  ];
}

/** Reads a store without opening it through the store code, which would migrate a version 1 file. */
function inspect(path: string): Seen {
  const database = new DatabaseSync(path, { readOnly: true });
  try { return { version: checkedVersion(database, path), sha256: "" }; }
  finally { database.close(); }
}

function checkedVersion(database: DatabaseSync, path: string): number {
  if (database.prepare("PRAGMA quick_check").all().map((row) => row.quick_check).join() !== "ok") throw Object.assign(new Error(`${path} failed its integrity check.`), { errcode: SQLITE_CORRUPT });
  return Number(database.prepare("PRAGMA user_version").get()?.user_version);
}

function seen(path: string): Seen {
  return { ...inspect(path), sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
}

/** Takes the lock through the sidecar's own store, which owns its path and its refusal. */
async function takeFleetStateLock(fleetStatePath: string): Promise<Hold> {
  const sidecarLock = new DurableRevocationStore({ statePath: fleetStatePath, command: "cairn tracked-work" });
  try {
    await sidecarLock.open();
  } catch (error) {
    return error instanceof RevocationStateLockedError ? { kind: "busy", holder: error.holder } : { kind: "failed", message: error instanceof Error ? error.message : String(error) };
  }
  return { kind: "held", release: () => sidecarLock.close() };
}

/** The sidecar takes the tracked work hold as a run lock, so the same call applies here. */
async function takeTrackedWorkHold(fleetStatePath: string): Promise<Hold> {
  const attempt = await tryTakeRunLock(trackedWorkHoldPath(trackedWorkStorePath(fleetStatePath)));
  if (attempt.kind === "held") return { kind: "held", release: () => attempt.lock.release() };
  return attempt.kind === "busy" ? { kind: "busy", holder: UNNAMED_STATE_HOLDER } : { kind: "failed", message: attempt.kind === "failed" ? attempt.message : "sqlite is unavailable" };
}

/** The fleet state lock protects asks and rulings, and the run lock protects tracked work. */
export async function whileSidecarStopped(fleetStatePath: string, output: Output, action: () => Promise<number>): Promise<number> {
  const held: Extract<Hold, { kind: "held" }>[] = [];
  try {
    for (const take of [() => takeFleetStateLock(fleetStatePath), () => takeTrackedWorkHold(fleetStatePath)]) {
      const attempt = await take();
      if (attempt.kind !== "held") {
        output.warn(attempt.kind === "busy" ? `The stores are held by ${attempt.holder}. Stop it first.` : `Cannot check the stores: ${attempt.message}`);
        return 1;
      }
      held.push(attempt);
    }
    return await action();
  } finally { for (const lock of held.reverse()) await lock.release(); }
}

export async function backupStores(fleetStatePath: string, folder: string, output: Output): Promise<number> {
  if (!isAbsolute(folder) || existsSync(folder)) {
    output.warn("The backup folder must be a new absolute path.");
    return 1;
  }
  return whileSidecarStopped(fleetStatePath, output, async () => {
    const stores = storesFor(fleetStatePath, existsSync(operatorRulingsPath(fleetStatePath)));
    const missing = stores.find((store) => !existsSync(store.livePath));
    if (missing !== undefined) {
      output.warn(`No ${missing.name} store at ${missing.livePath}.`);
      return 1;
    }
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const receipts: string[] = [];
    try {
      for (const store of stores) {
        // A read-only open fails on the hot journal a stopped sidecar can leave; holding both locks, the backup can roll it back.
        const source = new DatabaseSync(existingDatabaseUri(store.livePath, "rw"));
        try { await backup(source, join(folder, store.name)); } finally { source.close(); }
        const saved = seen(join(folder, store.name));
        receipts.push(`Backed up ${store.name}: version ${saved.version}, sha256 ${saved.sha256}`);
      }
    } catch (error) {
      rmSync(folder, { recursive: true, force: true });
      throw error;
    }
    // Receipts are printed only after every copy is saved.
    for (const receipt of receipts) output.print(receipt);
    return 0;
  });
}

export function removeLeftover(path: string, output: Output): void {
  try { rmSync(path, { force: true }); } catch (error) { output.warn(`Could not remove ${path}: ${error instanceof Error ? error.message : String(error)}`); }
}

/** Moves each live file aside, then the staged copy in unless the file goes; any failure puts every move back. Returns the originals to delete. */
async function swapStagedIn(stores: readonly Store[], renamer: Renamer): Promise<readonly string[]> {
  const moves: { from: string; to: string }[] = [];
  const originals: string[] = [];
  const move = async (from: string, to: string): Promise<void> => { await renamer.renameTemporaryDocument(from, to); moves.push({ from, to }); };
  try {
    for (const store of stores) {
      for (const path of [store.livePath, ...SIDE_SUFFIXES.map((suffix) => `${store.livePath}${suffix}`)]) {
        if (!existsSync(path)) continue;
        await move(path, `${path}${ORIGINAL_SUFFIX}`);
        originals.push(`${path}${ORIGINAL_SUFFIX}`);
      }
      await move(stagedPath(store), store.livePath);
    }
  } catch (error) {
    const stuck: string[] = [];
    for (const { from, to } of moves.reverse()) {
      try { await renamer.renameTemporaryDocument(to, from); } catch { stuck.push(`${to} -> ${from}`); }
    }
    if (stuck.length > 0) throw new Error(`Restore failed; move each file back by hand (from -> to): ${stuck.join(", ")}`, { cause: error });
    throw error;
  }
  return originals;
}

function copyLiveDatabase(from: string, to: string): void {
  copyFileSync(from, to);
  for (const suffix of SIDE_SUFFIXES) {
    try { copyFileSync(`${from}${suffix}`, `${to}${suffix}`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

function tableDefinitions(database: DatabaseSync, schema: "main" | "saved"): Map<string, string> {
  const rows = database.prepare(`SELECT name, sql FROM ${schema}.sqlite_schema WHERE type = 'table' ORDER BY name`).all();
  return new Map(rows.map(({ name, sql }) => [String(name), String(sql)]));
}

export function storeSchema(database: DatabaseSync, name: string): string {
  const tables = tableDefinitions(database, "main");
  // Older releases can read the same open pull tables and ignore the derived answers.
  if (name === "readiness") tables.delete(MERGE_READINESS_ANSWERS_TABLE);
  if (name === "lifted-stops") tables.delete(MERGE_STOPS_SWITCH_TABLE);
  return JSON.stringify([database.prepare("PRAGMA user_version").get()?.user_version, [...tables]]);
}

/** An exclusion names a table, a column (`table.column`) or one field of a JSON column (`table.column.field`). */
function sameRows(database: DatabaseSync, table: string, exclusions: Readonly<Record<string, string>>): boolean {
  const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const columns = database.prepare("SELECT name FROM pragma_table_xinfo(?, 'main') ORDER BY cid").all(table).map(({ name }) => String(name));
  // Group with binary text comparison and storage types so both row order and duplicates are handled.
  const values = columns.filter((name) => !Object.hasOwn(exclusions, `${table}.${name}`)).flatMap((name) => {
    const inside = `${table}.${name}.`;
    const fields = Object.keys(exclusions).filter((key) => key.startsWith(inside)).map((key) => `'$.${key.slice(inside.length)}'`);
    const column = fields.length === 0 ? identifier(name) : `in_order(json_remove(${[identifier(name), ...fields].join(", ")}))`;
    return [`${column} COLLATE BINARY`, `typeof(${column})`];
  }).join(", ");
  const groups = (schema: "main" | "saved") => `SELECT ${values}, count(*) FROM ${schema}.${identifier(table)} GROUP BY ${values}`;
  const changed = database.prepare(`WITH live_rows AS (${groups("main")}), saved_rows AS (${groups("saved")})
    SELECT 1 WHERE EXISTS (SELECT * FROM live_rows EXCEPT SELECT * FROM saved_rows)
                OR EXISTS (SELECT * FROM saved_rows EXCEPT SELECT * FROM live_rows)`).get();
  return changed === undefined;
}

function changedDefinitions(database: DatabaseSync): string[] {
  const [live, saved] = [tableDefinitions(database, "main"), tableDefinitions(database, "saved")];
  return [...new Set([...live.keys(), ...saved.keys()])].sort().filter((table) => live.get(table) !== saved.get(table));
}

const changedTables = (database: DatabaseSync, reformed: readonly string[], exclusions: Readonly<Record<string, string>> = {}): string[] =>
  [...tableDefinitions(database, "main").keys()].sort().filter((table) => !reformed.includes(table) && !Object.hasOwn(exclusions, table) && !sameRows(database, table, exclusions));

function migrateBackup(store: Store, savedPath: string, scratchState: string, backupVersion: number, liveVersion: number): void {
  switch (store.name) {
    case "operator-asks": openAsks(savedPath).close(); return;
    case "operator-rulings": openOperatorRulings(scratchState).close(); return;
    case "director-inbox": openInbox(savedPath).close(); return;
    case "lane-attempts": upgradeLaneAttempts(savedPath); return;
    case "tracked-work": {
      if (backupVersion >= liveVersion) return;
      const migrated = TrackedWorkStore.open(savedPath);
      if (migrated.kind !== "opened") throw new Error("The backup migration is busy.");
      migrated.store.close();
    }
  }
}

function liveStoreExists(path: string): boolean {
  try { statSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function oneLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replaceAll(/[\r\n]+/gu, " ");
}

/** The changed tables of a store. `rest`: why the others could not be compared, which only a store with a table in another form can say. */
type Changed = Readonly<{ tables: readonly string[]; rest?: string }>;

/** `leaveOut` changes both copies. */
function compareSaved(live: DatabaseSync, savedPath: string, liveVersion: number, exclusions?: Readonly<Record<string, string>>, leaveOut?: (copies: DatabaseSync) => void): Changed {
  live.function("in_order", { deterministic: true }, (record) => record === null ? null : inOrder(JSON.parse(String(record))));
  live.prepare("ATTACH DATABASE ? AS saved").run(existingDatabaseUri(savedPath, leaveOut === undefined ? "ro" : "rw"));
  try {
    if (live.prepare("PRAGMA saved.user_version").get()?.user_version !== liveVersion) throw new Error("Store versions differ.");
    const reformed = changedDefinitions(live);
    try {
      leaveOut?.(live);
      return { tables: [...reformed, ...changedTables(live, reformed, exclusions)] };
    } catch (error) {
      if (reformed.length === 0) throw error;
      return { tables: reformed, rest: oneLine(error) };
    }
  } finally { live.exec("DETACH DATABASE saved"); }
}

/** SQLite says of the live file itself that it is damaged. A busy file, or a problem with the saved one, is not this. */
class DamagedStoreError extends Error {}

function liveVersionOf(live: DatabaseSync, path: string): number {
  try { return checkedVersion(live, path); }
  catch (error) {
    if (![SQLITE_CORRUPT, SQLITE_NOTADB].includes(((error as { errcode?: number }).errcode ?? 0) % 256)) throw error;
    throw new DamagedStoreError(oneLine(error), { cause: error });
  }
}

function compareStore(store: Store, folder: string, scratch: string, copies: Map<string, RestoreCopy>, backedUp: boolean): Changed {
  const source = join(folder, store.name);
  if (!liveStoreExists(store.livePath)) {
    if (backedUp) copies.set(store.name, { backup: seen(source) });
    return { tables: [] };
  }
  const livePath = join(scratch, `${store.name}.live`);
  copyLiveDatabase(store.livePath, livePath);
  // Writable: a journal that a killed sidecar left is rolled back in this copy.
  const live = new DatabaseSync(livePath);
  try {
    const liveVersion = liveVersionOf(live, store.livePath);
    if (!backedUp) return { tables: [...tableDefinitions(live, "main").keys()] };
    const scratchState = join(scratch, "saved");
    const savedPath = store.name === "operator-rulings" ? operatorRulingsPath(scratchState) : join(scratch, store.name);
    // Compare the standalone backup file that the restore will install.
    copyFileSync(source, savedPath);
    const original = seen(savedPath);
    copies.set(store.name, { backup: original, liveVersion });
    // The sidecar may have stopped before opening its unversioned operator stores.
    if (store.name !== "tracked-work" && original.version === liveVersion && compareSaved(live, savedPath, liveVersion).tables.length === 0) return { tables: [] };
    migrateBackup(store, savedPath, scratchState, original.version, liveVersion);
    if (store.name === "director-inbox") openInbox(livePath).close();
    return compareSaved(live, savedPath, liveVersion, store.name === "tracked-work" ? trackedWorkExclusions(liveVersion) : EXCLUSIONS[store.name],
      store.name === "operator-rulings" || (store.name === "tracked-work" && liveVersion < GROUP_IS_REFRESHED_FROM) ? undefined : (copies) => { LEAVE_OUT[store.name as keyof typeof LEAVE_OUT](copies, folder); });
  } finally { live.close(); }
}

type StoreChange = Store & Readonly<Changed | { problem: string; damaged: boolean }>;

/** Each store that is not as it was saved, or that gives no answer. Compares the next one only when it is asked for. */
export function* storeChanges(stores: readonly Store[], folder: string, copies = new Map<string, RestoreCopy>()): Generator<StoreChange> {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-restore-"));
  try {
    for (const store of stores) {
      const backedUp = existsSync(join(folder, store.name));
      let change: StoreChange | undefined;
      try {
        const changed = compareStore(store, folder, scratch, copies, backedUp);
        if (changed.tables.length > 0) change = { ...store, ...changed, tables: changed.tables.map((table) => table.replaceAll(/[\r\n]/gu, " ")) };
      } catch (error) { change = { ...store, problem: oneLine(error), damaged: error instanceof DamagedStoreError }; }
      if (change !== undefined) yield change;
    }
  } finally {
    try { rmSync(scratch, { force: true, recursive: true, maxRetries: 3, retryDelay: 100 }); }
    catch (error) { process.emitWarning(`Cannot remove restore scratch folder: ${oneLine(error)}`); }
  }
}

export function checkUnchanged(stores: readonly Store[], folder: string, output: Output, copies = new Map<string, RestoreCopy>()): number {
  for (const change of storeChanges(stores, folder, copies)) {
    output.warn("tables" in change ? `Restore blocked by changes in ${change.name}.${change.tables[0]}.` : `Cannot compare the ${change.name} store: ${change.problem}`);
    return "tables" in change ? RESTORE_CHANGED_EXIT_CODE : 1;
  }
  return 0;
}

export async function restoreStores(
  fleetStatePath: string, folder: string, output: Output, renamer: Renamer = nodeRevocationStateFilesystem,
  { ifUnchanged = false }: Readonly<{ ifUnchanged?: boolean }> = {},
): Promise<number> {
  const includesRulings = existsSync(join(folder, "operator-rulings"));
  const stores = storesFor(fleetStatePath, includesRulings);
  const absent = stores.find((store) => !existsSync(join(folder, store.name)));
  if (!isAbsolute(folder) || absent !== undefined) {
    output.warn(isAbsolute(folder) ? `The backup folder has no ${absent?.name} file.` : "The backup folder must be an absolute path.");
    return 1;
  }
  const saved = new Map<string, RestoreCopy>();
  if (!ifUnchanged) for (const store of stores) saved.set(store.name, { backup: seen(join(folder, store.name)) });
  return whileSidecarStopped(fleetStatePath, output, async () => {
    if (ifUnchanged) {
      const checked = checkUnchanged(storesFor(fleetStatePath, true), folder, output, saved);
      if (checked !== 0) return checked;
    }
    const receipts: string[] = [];
    let originals: readonly string[];
    try {
      // Stage and verify every copy before any live file is touched.
      for (const store of stores) {
        const { backup: backupSeen, liveVersion } = saved.get(store.name)!;
        const replaced = liveVersion !== undefined ? `version ${liveVersion}` : existsSync(store.livePath)
          ? (() => { try { return `version ${inspect(store.livePath).version}`; } catch { return "an unreadable file"; } })() : "no file";
        mkdirSync(dirname(store.livePath), { recursive: true, mode: 0o700 });
        copyFileSync(join(folder, store.name), stagedPath(store));
        const staged = seen(stagedPath(store));
        if (staged.sha256 !== backupSeen.sha256) throw new Error(`The staged ${store.name} copy does not match its backup.`);
        receipts.push(`Restored ${store.name}: ${replaced} replaced by version ${staged.version}, sha256 ${staged.sha256}`);
      }
      originals = await swapStagedIn(stores, renamer);
    } finally {
      for (const store of stores) removeLeftover(stagedPath(store), output);
    }
    for (const receipt of receipts) output.print(receipt);
    if (!includesRulings && existsSync(operatorRulingsPath(fleetStatePath))) {
      output.print("Kept current operator-rulings: not in backup.");
    }
    // Cleanup can fail after the restore has committed.
    for (const original of originals) removeLeftover(original, output);
    try { reconcileAskImages(operatorAsksPath(fleetStatePath)); }
    catch (error) {
      output.warn(`Restore committed. Answer image cleanup failed (${(error as NodeJS.ErrnoException).code ?? "unreadable"}).`);
      return 1;
    }
    return 0;
  });
}
