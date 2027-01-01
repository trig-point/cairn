import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const POINTER_FILE = "pointer.json";
export const POINTER_READER = "host-deploy-pointer.mts";
export const START_FILE = "host-deploy-start.mts";
export const VERSION_FILES = ["host-deploy-runner.mts", "run-journal.mts", "windows-run-job-type.mts"];

// CAI-8217 decides how the recorded Node path is used.
export type Version = { bundleHash: string; nodePath: string };
export type Pointer = { current: Version; previous: Version | null };

const digest = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
const bundleDigest = (folder: string): string => digest(VERSION_FILES.map((name) => digest(readFileSync(join(folder, name)))).join(""));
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
  for (const name of VERSION_FILES) {
    if (dirname(realpathSync(join(folder, name))) !== actualFolder) throw new Error("Version file is outside its folder");
  }
  if (bundleDigest(folder) !== expected) throw new Error("Bundle hash does not match");
}

async function checkVersion(runner: string, expected: string, selfTest: (runner: string, expected: string) => Promise<void>): Promise<void> {
  const started = Date.now();
  console.error("Checking runner version...");
  const progress = setInterval(() => console.error(`Checking runner version (${String(Math.floor((Date.now() - started) / 1_000))} s)...`), 2_000);
  try { await selfTest(runner, expected); } finally { clearInterval(progress); }
}

export function readPointer(root: string): Pointer {
  const value: unknown = JSON.parse(readFileSync(join(root, POINTER_FILE), "utf8"));
  const version = (entry: unknown): entry is Version => typeof entry === "object" && entry !== null
    && "bundleHash" in entry && typeof entry.bundleHash === "string" && /^[0-9a-f]{64}$/u.test(entry.bundleHash)
    && "nodePath" in entry && typeof entry.nodePath === "string" && entry.nodePath.length > 0;
  if (typeof value !== "object" || value === null || !("current" in value) || !version(value.current)
    || !("previous" in value) || value.previous !== null && !version(value.previous)) throw new Error("Invalid runner pointer");
  return { current: value.current, previous: value.previous };
}

export function readCurrentRunner(root: string): { runner: string; version: Version } {
  const { current } = readPointer(root);
  const versions = join(root, "versions");
  const folder = join(versions, current.bundleHash);
  try {
    checkBundle(folder, versions, current.bundleHash);
    return { runner: join(folder, VERSION_FILES[0]!), version: current };
  } catch (error) {
    throw new Error(`Runner version ${current.bundleHash} is unavailable or damaged`, { cause: error });
  }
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

export async function installRunner(root: string, files: readonly { name: string; source: string }[], bundleHash: string,
  nodePath: string, selfTest: (runner: string, expected: string) => Promise<void>): Promise<void> {
  const versions = join(root, "versions");
  mkdirSync(versions, { recursive: true });
  const folder = join(versions, bundleHash);
  const entry = lstatSync(folder, { throwIfNoEntry: false });
  let damaged: { cause: unknown } | undefined;
  if (entry !== undefined) {
    try { checkBundle(folder, versions, bundleHash); } catch (cause) { damaged = { cause }; }
  }
  if (entry === undefined || damaged !== undefined) {
    const temporary = mkdtempSync(join(versions, ".install-"));
    try {
      for (const { name, source } of files) {
        if (VERSION_FILES.includes(name)) writeFileSync(join(temporary, name), readFileSync(source), { flag: "wx", flush: true });
      }
      if (bundleDigest(temporary) !== bundleHash) throw new Error("Runner bundle hash does not match");
      await checkVersion(join(temporary, VERSION_FILES[0]!), bundleHash, selfTest);
      if (bundleDigest(temporary) !== bundleHash) throw new Error("Runner bundle changed during self-test");
      publishVersion(temporary, folder, versions, damaged);
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  }
  checkBundle(folder, versions, bundleHash);
  await checkVersion(join(folder, VERSION_FILES[0]!), bundleHash, selfTest);
  const previous = existsSync(join(root, POINTER_FILE)) ? readPointer(root) : undefined;
  const current = { bundleHash, nodePath };
  const unchanged = previous?.current.bundleHash === bundleHash && previous.current.nodePath === nodePath;
  const pointer: Pointer = { current, previous: unchanged ? previous.previous : previous?.current ?? null };
  const reader = files.find(({ name }) => name === POINTER_READER);
  const start = files.find(({ name }) => name === START_FILE);
  if (reader === undefined || start === undefined) throw new Error("Runner launcher files are missing");
  replace(join(root, POINTER_READER), readFileSync(reader.source));
  replace(join(root, POINTER_FILE), JSON.stringify(pointer));
  replace(join(root, VERSION_FILES[0]!), readFileSync(start.source));
}
