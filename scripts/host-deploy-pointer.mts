import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const POINTER_FILE = "pointer.json";
const PENDING_SWITCH_FILE = "runner-switch.json";
export const FAILED_SWITCH_FILE = "runner-switch-failed.json";

type LayoutFile = { name: string; installed: string; fact: string };
export const RUNNER_LAYOUT: { readonly version: readonly LayoutFile[]; readonly root: readonly LayoutFile[] } = {
  version: [
    { name: "host-deploy-runner.mts", installed: "host-deploy-runner.mts", fact: "runnerSha256" },
    { name: "run-journal.mts", installed: "run-journal.mts", fact: "journalSha256" },
    { name: "windows-run-job-type.mts", installed: "windows-run-job-type.mts", fact: "jobSha256" },
  ],
  root: [
    { name: "host-deploy-pointer.mts", installed: "host-deploy-pointer.mts", fact: "readerSha256" },
    { name: "host-deploy-start.mts", installed: "host-deploy-runner.mts", fact: "startSha256" },
  ],
};

type Version = { bundleHash: string; nodePath: string };
type Pointer = { current: Version; previous: Version | null };
type PendingSwitch = { digest: string; sourceDir: string; bundleHash: string; nodePath: string; recordedAt: string };
type SelfTest = (runner: string, expected: string) => Promise<void>;

const ENTRY_FILE = RUNNER_LAYOUT.version[0]!.installed;
const HASH = /^[0-9a-f]{64}$/u;
const SAVED_SET = /^([0-9a-f]{64})\.stores$/u;
const digest = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
const bundleDigest = (folder: string): string => digest(RUNNER_LAYOUT.version.map(({ installed }) => digest(readFileSync(join(folder, installed)))).join(""));
const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isHash = (value: unknown): value is string => typeof value === "string" && HASH.test(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
// Match JOURNAL_REPLACE_DELAYS_MS in packages/contract/src/run-journal.ts.
const REPLACE_DELAYS_MS = [20, 40, 80, 140, 220];
const pauseBuffer = new Int32Array(new SharedArrayBuffer(4));

function renameHeld(source: string, destination: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try { renameSync(source, destination); return; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const wait = REPLACE_DELAYS_MS[attempt];
      if ((code !== "EPERM" && code !== "EBUSY") || wait === undefined) throw error;
      Atomics.wait(pauseBuffer, 0, 0, wait);
    }
  }
}

function checkBundle(folder: string, versions: string, expected: string): void {
  const actualFolder = realpathSync(folder);
  if (dirname(actualFolder) !== realpathSync(versions)) throw new Error("Version folder is outside versions");
  for (const { installed } of RUNNER_LAYOUT.version) {
    if (dirname(realpathSync(join(folder, installed))) !== actualFolder) throw new Error("Version file is outside its folder");
  }
  if (bundleDigest(folder) !== expected) throw new Error("Bundle hash does not match");
}

async function checkVersion(runner: string, expected: string, selfTest: SelfTest): Promise<void> {
  const started = Date.now();
  console.error("Checking runner version...");
  const progress = setInterval(() => console.error(`Checking runner version (${String(Math.floor((Date.now() - started) / 1_000))} s)...`), 2_000);
  try { await selfTest(runner, expected); } finally { clearInterval(progress); }
}

function runSelfTest(runner: string, expected: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [runner, "self-test", expected], { timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error !== null || stdout !== `Runner self-test passed: ${expected}\n`) {
        reject(new Error(`Runner self-test failed: ${stderr.trim() || error?.message || "no confirmation"}`, error === null ? undefined : { cause: error }));
      } else resolve();
    });
  });
}

export function readPointer(root: string): Pointer {
  const value: unknown = JSON.parse(readFileSync(join(root, POINTER_FILE), "utf8"));
  const version = (entry: unknown): entry is Version => isRecord(entry) && isHash(entry.bundleHash) && isText(entry.nodePath);
  if (!isRecord(value) || !version(value.current) || !("previous" in value) || value.previous !== null && !version(value.previous)) throw new Error("Invalid runner pointer");
  return { current: value.current, previous: value.previous };
}

export const pendingSwitchPath = (owned: string): string => join(owned, PENDING_SWITCH_FILE);
const parsePendingSwitch = (value: unknown): PendingSwitch | undefined =>
  isRecord(value) && isHash(value.digest) && isHash(value.bundleHash) && isText(value.sourceDir) && isText(value.nodePath) && isText(value.recordedAt)
    ? { digest: value.digest, sourceDir: value.sourceDir, bundleHash: value.bundleHash, nodePath: value.nodePath, recordedAt: value.recordedAt } : undefined;

function readPendingSwitch(root: string): { kind: "none" } | { kind: "unreadable"; cause: string } | { kind: "pending"; request: PendingSwitch } {
  const path = pendingSwitchPath(join(root, "private"));
  if (!existsSync(path)) return { kind: "none" };
  try {
    const parsed = parsePendingSwitch(JSON.parse(readFileSync(path, "utf8")));
    return parsed === undefined ? { kind: "unreadable", cause: "Invalid pending runner switch" } : { kind: "pending", request: parsed };
  } catch (error) { return { kind: "unreadable", cause: errorMessage(error) }; }
}

export function recordPendingSwitch(owned: string, runDigest: string, releaseDir: string, nodePath = process.execPath): boolean {
  const sourceDir = join(releaseDir, "scripts", "host-deploy");
  if (!existsSync(sourceDir) || [...RUNNER_LAYOUT.version, ...RUNNER_LAYOUT.root].some(({ name }) => !existsSync(join(sourceDir, name)))) return false;
  mkdirSync(owned, { recursive: true });
  replace(pendingSwitchPath(owned), JSON.stringify({ digest: runDigest, sourceDir, bundleHash: bundleDigest(sourceDir), nodePath, recordedAt: new Date().toISOString() } satisfies PendingSwitch));
  return true;
}

export function clearPendingSwitchForDigest(owned: string, runDigest: string): void {
  const path = pendingSwitchPath(owned);
  if (!existsSync(path)) return;
  try { if (parsePendingSwitch(JSON.parse(readFileSync(path, "utf8")))?.digest === runDigest) rmSync(path, { force: true }); }
  catch (error) { console.error(`Could not inspect pending runner switch ${path}: ${errorMessage(error)}`); }
}

function readFactsVersion(factsPath: string): { ok: true; version: string | undefined } | { ok: false } {
  try {
    const parsed: unknown = JSON.parse(readFileSync(factsPath, "utf8"));
    if (!isRecord(parsed)) return { ok: false };
    if (parsed.programs === undefined) return { ok: true, version: undefined };
    if (!isRecord(parsed.programs)) return { ok: false };
    return parsed.programs.version === undefined ? { ok: true, version: undefined } : isHash(parsed.programs.version) ? { ok: true, version: parsed.programs.version } : { ok: false };
  } catch (error) { console.error(`Unreadable run facts ${factsPath}: ${errorMessage(error)}`); return { ok: false }; }
}

type RunInspection = { openRuns: { digest: string; version: string | undefined }[]; unreadable: boolean };

function inspectRunFolder(root: string, runFolder: string, runDigest: string, openMap: Map<string, string | undefined>): boolean {
  const journalPath = join(runFolder, "journal.json"), factsPath = join(runFolder, "facts.json");
  const hasFacts = existsSync(factsPath), facts = hasFacts ? readFactsVersion(factsPath) : undefined;
  let unreadable = facts !== undefined && !facts.ok;
  if (!existsSync(journalPath)) return unreadable;
  let journal: unknown;
  try { journal = JSON.parse(readFileSync(journalPath, "utf8")); }
  catch (error) { console.error(`Unreadable run journal ${journalPath}: ${errorMessage(error)}`); openMap.set(runDigest, facts?.ok ? facts.version : undefined); return true; }
  if (!isRecord(journal) || typeof journal.id !== "string" || (journal.end !== null && typeof journal.end !== "string")) {
    openMap.set(runDigest, facts?.ok ? facts.version : undefined); return true;
  }
  const open = journal.end === null || (!existsSync(join(runFolder, "manual-recovery")) && existsSync(join(runFolder, "result.json")) && statSync(join(root, "receipts", `${runDigest}.json`), { throwIfNoEntry: false })?.isFile() !== true);
  if (open) { if (!hasFacts) unreadable = true; openMap.set(runDigest, facts?.ok ? facts.version : undefined); }
  return unreadable;
}

function inspectRuns(root: string): RunInspection {
  const owned = join(root, "private");
  if (!existsSync(owned)) return { openRuns: [], unreadable: false };
  const runsDir = join(owned, "runs"), openMap = new Map<string, string | undefined>();
  let unreadable = false;
  const readEntries = (folder: string): string[] => {
    try { return existsSync(folder) ? readdirSync(folder) : []; }
    catch (error) { console.error(`Could not list ${folder}: ${errorMessage(error)}`); unreadable = true; return []; }
  };
  for (const runDigest of readEntries(runsDir).filter((name) => HASH.test(name))) {
    if (inspectRunFolder(root, join(runsDir, runDigest), runDigest, openMap)) unreadable = true;
  }
  for (const name of readEntries(owned)) {
    const runDigest = SAVED_SET.exec(name)?.[1];
    if (runDigest === undefined || openMap.has(runDigest) || !existsSync(join(owned, name, "restore-plan.json")) || existsSync(join(runsDir, runDigest, "manual-recovery"))) continue;
    const factsPath = join(runsDir, runDigest, "facts.json"), facts = existsSync(factsPath) ? readFactsVersion(factsPath) : undefined;
    if (facts === undefined || !facts.ok) unreadable = true;
    openMap.set(runDigest, facts?.ok ? facts.version : undefined);
  }
  return { openRuns: [...openMap].map(([runDigest, version]) => ({ digest: runDigest, version })), unreadable };
}

const openRunVersionHash = (runs: RunInspection): string | undefined => {
  const hashes = [...new Set(runs.openRuns.map((entry) => entry.version).filter((hash): hash is string => hash !== undefined))];
  return hashes.length === 1 ? hashes[0] : undefined;
};
const versionForHash = (pointer: Pointer, bundleHash: string): Version =>
  bundleHash === pointer.current.bundleHash ? pointer.current : bundleHash === pointer.previous?.bundleHash ? pointer.previous : { bundleHash, nodePath: pointer.current.nodePath };

export function readCurrentRunner(root: string): { runner: string; version: Version } {
  const pointer = readPointer(root), versions = join(root, "versions"), openVersion = openRunVersionHash(inspectRuns(root));
  if (openVersion !== undefined) {
    try { checkBundle(join(versions, openVersion), versions, openVersion); return { runner: join(versions, openVersion, ENTRY_FILE), version: versionForHash(pointer, openVersion) }; }
    catch (error) { console.error(`Open run version ${openVersion} is unavailable: ${errorMessage(error)}`); }
  }
  const folder = join(versions, pointer.current.bundleHash);
  try { checkBundle(folder, versions, pointer.current.bundleHash); return { runner: join(folder, ENTRY_FILE), version: pointer.current }; }
  catch (error) { throw new Error(`Runner version ${pointer.current.bundleHash} is unavailable or damaged`, { cause: error }); }
}

export function pruneVersions(root: string): string[] {
  let pointer: Pointer;
  try { pointer = readPointer(root); }
  catch (error) { console.error(`Skipping version cleanup; pointer is unreadable: ${errorMessage(error)}`); return []; }
  const pending = readPendingSwitch(root), runs = inspectRuns(root);
  if (pending.kind === "unreadable") { console.error(`Skipping version cleanup; pending switch is unreadable: ${pending.cause}`); return []; }
  if (runs.unreadable || runs.openRuns.some((entry) => entry.version === undefined)) return [];
  const keep = new Set<string>([pointer.current.bundleHash, ...(pointer.previous === null ? [] : [pointer.previous.bundleHash]),
    ...(pending.kind === "pending" ? [pending.request.bundleHash] : []), ...runs.openRuns.flatMap((entry) => entry.version === undefined ? [] : [entry.version])]);
  const versions = join(root, "versions"), deleted: string[] = [];
  if (!existsSync(versions)) return deleted;
  for (const name of readdirSync(versions)) {
    if (!HASH.test(name) || keep.has(name)) continue;
    try { rmSync(join(versions, name), { recursive: true, force: true }); deleted.push(name); }
    catch (error) { console.error(`Could not remove old runner version ${name}: ${errorMessage(error)}`); }
  }
  return deleted;
}

function replace(path: string, bytes: Buffer | string): void {
  const temporary = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, bytes, { flush: true });
  try { renameHeld(temporary, path); } catch (error) { rmSync(temporary, { force: true }); throw error; }
}

function publishVersion(temporary: string, folder: string, versions: string, damaged: { cause: unknown } | undefined): void {
  if (damaged === undefined) { renameHeld(temporary, folder); return; }
  const saved = join(mkdtempSync(join(versions, ".damaged-")), "version");
  try { renameHeld(folder, saved); } catch (error) { throw new AggregateError([damaged.cause, error], "Could not preserve the damaged runner", { cause: error }); }
  try { renameHeld(temporary, folder); } catch (error) {
    try { renameHeld(saved, folder); } catch (restore) { throw new AggregateError([error, restore], "Could not install or restore the runner", { cause: restore }); }
    throw error;
  }
}

function writeRootFiles(root: string, files: readonly { name: string; source: string }[], pointer: Pointer): void {
  const rootFiles = RUNNER_LAYOUT.root.map((spec) => {
    const found = files.find(({ name }) => name === spec.name);
    if (found === undefined) throw new Error(`Runner launcher file is missing: ${spec.name}`);
    return { installed: spec.installed, source: found.source };
  });
  for (const file of rootFiles) if (file.installed !== ENTRY_FILE) replace(join(root, file.installed), readFileSync(file.source));
  replace(join(root, POINTER_FILE), JSON.stringify(pointer));
  for (const file of rootFiles) if (file.installed === ENTRY_FILE) replace(join(root, file.installed), readFileSync(file.source));
}

export async function installRunner(root: string, files: readonly { name: string; source: string }[], bundleHash: string,
  nodePath: string, selfTest: SelfTest = runSelfTest): Promise<void> {
  const versions = join(root, "versions");
  mkdirSync(versions, { recursive: true });
  const folder = join(versions, bundleHash);
  const entry = lstatSync(folder, { throwIfNoEntry: false });
  let damaged: { cause: unknown } | undefined;
  if (entry !== undefined) {
    try { checkBundle(folder, versions, bundleHash); } catch (cause) { damaged = { cause }; }
  }
  const versionMap = new Map(RUNNER_LAYOUT.version.map((spec) => [spec.name, spec.installed]));
  if (entry === undefined || damaged !== undefined) {
    const temporary = mkdtempSync(join(versions, ".install-"));
    try {
      for (const { name, source } of files) {
        const installed = versionMap.get(name);
        if (installed !== undefined) writeFileSync(join(temporary, installed), readFileSync(source), { flag: "wx", flush: true });
      }
      if (bundleDigest(temporary) !== bundleHash) throw new Error("Runner bundle hash does not match");
      await checkVersion(join(temporary, ENTRY_FILE), bundleHash, selfTest);
      if (bundleDigest(temporary) !== bundleHash) throw new Error("Runner bundle changed during self-test");
      publishVersion(temporary, folder, versions, damaged);
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  }
  checkBundle(folder, versions, bundleHash);
  await checkVersion(join(folder, ENTRY_FILE), bundleHash, selfTest);
  const previous = existsSync(join(root, POINTER_FILE)) ? readPointer(root) : undefined;
  const current = { bundleHash, nodePath };
  const unchanged = previous?.current.bundleHash === bundleHash && previous.current.nodePath === nodePath;
  writeRootFiles(root, files, { current, previous: unchanged ? previous.previous : previous?.current ?? null });
}

async function tryWithLock<Result>(root: string, action: () => Promise<Result>): Promise<{ locked: true; value: Result } | { locked: false }> {
  const owned = join(root, "private");
  mkdirSync(owned, { recursive: true });
  const database = new DatabaseSync(join(owned, "run.lock"));
  database.exec("PRAGMA busy_timeout = 0");
  try { database.exec("BEGIN IMMEDIATE"); } catch (error) {
    database.close();
    if ((error as { errcode?: unknown } | undefined)?.errcode === 5 || /database is locked/u.test(errorMessage(error))) {
      console.error(`Another host update holds ${join(owned, "run.lock")}: ${errorMessage(error)}`);
      return { locked: false };
    }
    throw error;
  }
  try { return { locked: true, value: await action() }; }
  finally { try { database.exec("ROLLBACK"); } finally { database.close(); } }
}

async function applyPendingSwitch(root: string, request: PendingSwitch, selfTest: SelfTest): Promise<string | undefined> {
  const owned = join(root, "private"), pendingPath = pendingSwitchPath(owned);
  try {
    await installRunner(root, [...RUNNER_LAYOUT.version, ...RUNNER_LAYOUT.root].map(({ name }) => ({ name, source: join(request.sourceDir, name) })), request.bundleHash, request.nodePath, selfTest);
    rmSync(pendingPath, { force: true });
    pruneVersions(root);
    return request.bundleHash;
  } catch (error) {
    console.error(`Runner switch to ${request.bundleHash} failed: ${errorMessage(error)}`);
    try { replace(join(owned, FAILED_SWITCH_FILE), JSON.stringify({ ...request, failedAt: new Date().toISOString(), error: errorMessage(error) })); rmSync(pendingPath, { force: true }); }
    catch (saveError) { console.error(`Could not record failed runner switch: ${errorMessage(saveError)}`); }
    return undefined;
  }
}

/** Completes any pending switch under the run lock, validates the version to launch, and falls back to previous on failure. */
export async function prepareStart(root: string, options: { selfTest?: SelfTest; argv?: readonly string[] } = {}): Promise<{ runner: string; version: Version }> {
  if ((options.argv ?? process.argv.slice(2))[0] === "self-test") return readCurrentRunner(root);
  const selfTest = options.selfTest ?? runSelfTest, versions = join(root, "versions");
  const verify = async (version: Version, tested: string | undefined): Promise<{ runner: string; version: Version }> => {
    const folder = join(versions, version.bundleHash), runner = join(folder, ENTRY_FILE);
    checkBundle(folder, versions, version.bundleHash);
    if (tested !== version.bundleHash) await selfTest(runner, version.bundleHash);
    return { runner, version };
  };
  const select = async (locked: boolean): Promise<{ runner: string; version: Version }> => {
    const runs = inspectRuns(root);
    const pending = locked && runs.openRuns.length === 0 && !runs.unreadable ? readPendingSwitch(root) : { kind: "none" as const };
    const tested = pending.kind === "pending" ? await applyPendingSwitch(root, pending.request, selfTest) : undefined;
    const pointer = readPointer(root), openVersion = openRunVersionHash(runs);
    if (openVersion !== undefined) {
      try { return await verify(versionForHash(pointer, openVersion), tested); }
      catch (error) { console.error(`Open run version ${openVersion} failed start check: ${errorMessage(error)}`); }
    }
    try {
      const selected = await verify(pointer.current, tested);
      if (locked && !runs.unreadable) pruneVersions(root);
      return selected;
    } catch (currentError) {
      if (pointer.previous === null) throw new Error(`Runner version ${pointer.current.bundleHash} is unavailable or damaged`, { cause: currentError });
      console.error(`Runner version ${pointer.current.bundleHash} failed start check, falling back to ${pointer.previous.bundleHash}: ${errorMessage(currentError)}`);
      try {
        const fallback = await verify(pointer.previous, tested);
        // Flip the pointer under the lock so the previous runner's lock check accepts it.
        if (locked && runs.openRuns.length === 0) replace(join(root, POINTER_FILE), JSON.stringify({ current: pointer.previous, previous: null } satisfies Pointer));
        return fallback;
      } catch (previousError) {
        throw new AggregateError([currentError, previousError], `Runner versions ${pointer.current.bundleHash} and ${pointer.previous.bundleHash} are unavailable or damaged`, { cause: previousError });
      }
    }
  };
  const attempt = await tryWithLock(root, () => select(true));
  return attempt.locked ? attempt.value : select(false);
}
