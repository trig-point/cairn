import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
  const folder = join(root, "versions", current.bundleHash);
  try {
    const versions = realpathSync(join(root, "versions"));
    if (dirname(realpathSync(folder)) !== versions) throw new Error("Version folder is outside versions");
    for (const name of VERSION_FILES) {
      const file = join(folder, name);
      if (dirname(realpathSync(file)) !== realpathSync(folder)) throw new Error("Version file is outside its folder");
    }
    if (bundleDigest(folder) !== current.bundleHash) throw new Error("Bundle hash does not match");
    return { runner: join(folder, VERSION_FILES[0]!), version: current };
  } catch (error) {
    throw new Error(`Runner version ${current.bundleHash} is unavailable or damaged`, { cause: error });
  }
}

function replace(path: string, bytes: Buffer | string): void {
  const temporary = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, bytes, { flush: true });
  try { renameSync(temporary, path); } catch (error) { rmSync(temporary, { force: true }); throw error; }
}

export async function installRunner(root: string, files: readonly { name: string; source: string }[], bundleHash: string,
  nodePath: string, selfTest: (runner: string, expected: string) => Promise<void>): Promise<void> {
  const versions = join(root, "versions");
  mkdirSync(versions, { recursive: true });
  const folder = join(versions, bundleHash);
  if (!existsSync(folder)) {
    const temporary = mkdtempSync(join(versions, ".install-"));
    try {
      for (const { name, source } of files) {
        if (VERSION_FILES.includes(name)) copyFileSync(source, join(temporary, name));
      }
      await selfTest(join(temporary, VERSION_FILES[0]!), bundleHash);
      if (bundleDigest(temporary) !== bundleHash) throw new Error("Runner bundle hash does not match");
      renameSync(temporary, folder);
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  }
  if (bundleDigest(folder) !== bundleHash) throw new Error(`Runner version ${bundleHash} is damaged`);
  await selfTest(join(folder, VERSION_FILES[0]!), bundleHash);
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
