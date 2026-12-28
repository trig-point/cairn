import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { launcherDigests, launcherHashes, launcherKey, launcherManifestPath, launcherSource, launcherSourceMatches, withLauncherLock } from "./launcher-source.ts";
import { HostLauncherUpdateFailed } from "./setup-types.ts";
import { bootstrapPaths } from "./uninstall-layout.ts";

async function regularFile(path: string): Promise<Buffer | undefined> {
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (entry === undefined) return undefined;
  if (!entry.isFile()) throw new Error(`Conflicting launcher file: ${path}`);
  return readFile(path);
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const key = (path: string) => launcherKey("win32", path);

function verifiedDigest(path: string, bytes: Buffer | undefined, hashes: Record<string, string[]>): string {
  const recorded = launcherDigests(hashes, "win32", path);
  const actual = bytes === undefined ? undefined : sha256(bytes);
  if (actual === undefined || !recorded.includes(actual)) throw new Error(`Cannot verify launcher ownership: ${path}`);
  return actual;
}

async function launcherUpdate(paths: NonNullable<ReturnType<typeof bootstrapPaths>>, checkout: string, required = false) {
  const command = join(paths.bin, "cairn.cmd");
  const script = join(paths.bin, "cairn.mjs");
  const commandBytes = await regularFile(command);
  const scriptBytes = await regularFile(script);
  const manifest = launcherManifestPath(paths.tools);
  const bytes = await regularFile(manifest);
  if (commandBytes === undefined && scriptBytes === undefined && bytes === undefined) {
    if (required) throw new Error("The published Cairn launcher is missing.");
    return undefined;
  }
  const owned: unknown = bytes === undefined ? undefined : JSON.parse(bytes.toString("utf8"));
  if (typeof owned !== "object" || owned === null || Array.isArray(owned)) throw new Error(`Invalid launcher ownership: ${manifest}`);
  const hashes = launcherHashes(owned);
  verifiedDigest(command, commandBytes, hashes);
  const previous = verifiedDigest(script, scriptBytes, hashes);
  const binary = join(checkout, "packages", "cli", "dist", "bin.js");
  const binaryDigest = sha256(await readFile(binary));
  if (launcherSourceMatches(scriptBytes!.toString("utf8"), checkout, binary, binaryDigest)) return undefined;
  const next = launcherSource(checkout, "cairn", binary, binaryDigest);
  for (const alias of Object.keys(hashes)) if (key(alias) === key(script)) delete hashes[alias];
  hashes[script] = [previous, sha256(next)];
  return { manifest, hashes, script, next };
}

export async function windowsHostLauncherCurrent(environment: NodeJS.ProcessEnv, checkout: string, required = false): Promise<boolean> {
  const paths = bootstrapPaths(environment, "win32", "");
  return paths === undefined ? !required : await launcherUpdate(paths, checkout, required) === undefined;
}

export async function refreshWindowsHostLauncher(environment: NodeJS.ProcessEnv, checkout: string): Promise<void> {
  try {
    const paths = bootstrapPaths(environment, "win32", "");
    if (paths === undefined || (!existsSync(paths.tools) && await launcherUpdate(paths, checkout) === undefined)) return;
    await withLauncherLock(paths.tools, async () => {
      const update = await launcherUpdate(paths, checkout);
      if (update === undefined) return;
      await writeConfigFileAtomically(update.manifest, JSON.stringify(update.hashes), { replaceExisting: true });
      await writeConfigFileAtomically(update.script, update.next, { replaceExisting: true });
    });
  } catch (error) {
    throw new HostLauncherUpdateFailed(`Host installed, but the Cairn launcher could not be updated. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
