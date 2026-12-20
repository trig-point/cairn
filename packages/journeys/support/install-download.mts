// Fetches what a person downloads for the selected build, so install runs start from the published bundle, not the checkout.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Readable } from "node:stream";
import { bootstrapKeys, publicKeys } from "../../../scripts/archive-names.mts";

export type PublishedBuild = { build: string; downloads: string };
type Unpack = (archive: string, into: string) => Promise<void>;

export function captureCommandOutput(stdout: Readable, stderr: Readable) {
  const output: Buffer[] = [], standardOutput: Buffer[] = [];
  stdout.on("data", (chunk: Buffer) => { standardOutput.push(chunk); output.push(chunk); });
  stderr.on("data", (chunk: Buffer) => { output.push(chunk); });
  return () => ({ stdout: Buffer.concat(standardOutput).toString("utf8"), output: Buffer.concat(output).toString("utf8") });
}

/** The selected build and anonymous HTTPS downloads base; install-runs.yml sets both in every install mode. */
export function publishedBuild(environment = process.env): PublishedBuild {
  const build = environment.CAIRN_INSTALL_BUILD, downloads = environment.CAIRN_INSTALL_DOWNLOADS;
  if (!build || !/^[a-f0-9]{40}$/u.test(build)) throw new Error("Published install build is missing or invalid");
  if (!downloads) throw new Error("Public install downloads URL is missing");
  const url = new URL(downloads);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("Install downloads require an anonymous HTTPS URL");
  return { build, downloads: downloads.replace(/\/$/u, "") };
}

const untar: Unpack = (archive, into) => new Promise((resolveUnpack, reject) => {
  const child = spawn("tar", ["-xzf", archive, "-C", into], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let errors = "";
  child.stderr.on("data", (chunk: Buffer) => { errors += chunk.toString(); });
  child.once("error", reject);
  child.once("close", code => { if (code === 0) resolveUnpack(); else reject(new Error(`tar exited ${code}: ${errors.trim()}`)); });
});

/**
 * Downloads the selected build's bootstrap bundle or runtime archive with its `.sha256`, refuses a digest or name mismatch,
 * and unpacks it into a fresh `<kind>-<build>` folder under `directory`. Returns the unpacked root, as the person's `cd` target.
 */
export async function fetchPublished(kind: "bootstrap" | "runtime", selected: PublishedBuild, directory: string, request: typeof fetch = fetch, unpack = untar): Promise<string> {
  const keys = kind === "bootstrap" ? bootstrapKeys(selected.build) : publicKeys(selected.build), name = basename(keys.archive);
  const get = async (key: string) => {
    const url = `${selected.downloads}/${key}`;
    const response = await request(url, { redirect: "error", signal: AbortSignal.timeout(600_000) });
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(`Published ${kind} download failed: ${url} (HTTP ${response.status})`); }
    return response.body;
  };
  const line = /^([0-9a-f]{64}) {2}(\S+)\n?$/u.exec(await new Response(await get(keys.checksum)).text());
  if (line?.[2] !== name) throw new Error(`Published ${kind} checksum is malformed or names another file: ${keys.checksum}`);
  const folder = join(directory, `${kind}-${selected.build}`);
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const archive = join(folder, name), digest = createHash("sha256"), file = await open(archive, "wx", 0o600);
  try { for await (const chunk of await get(keys.archive)) { digest.update(chunk); await file.writeFile(chunk); } }
  finally { await file.close(); }
  const actual = digest.digest("hex");
  if (actual !== line[1]) { await rm(folder, { recursive: true, force: true }); throw new Error(`Published ${kind} checksum failed for ${name}: expected ${line[1]}, got ${actual}`); }
  await unpack(archive, folder);
  const root = join(folder, name.replace(/\.tar\.gz$/u, ""));
  if (!(await lstat(root).catch(() => undefined))?.isDirectory()) throw new Error(`Published ${kind} did not unpack to ${basename(root)}`);
  return root;
}

/** The selected build's own CLI from its runtime archive, refused unless `--version` names that build. */
export async function publishedCli(selected: PublishedBuild, directory: string, command: (program: string, args: string[]) => Promise<{ code: number; stdout: string }>, request: typeof fetch = fetch, unpack = untar): Promise<string> {
  const bin = join(await fetchPublished("runtime", selected, directory, request, unpack), "packages", "cli", "dist", "bin.js");
  // Match the Node arguments in the public launchers.
  const { code, stdout } = await command(process.execPath, ["--disable-warning=ExperimentalWarning", bin, "--version"]);
  if (code !== 0) throw new Error(`Published CLI --version exited ${code}`);
  const reported = stdout.trim();
  if (reported !== `cairn ${selected.build}`) throw new Error(`Published CLI reported "${reported}", expected "cairn ${selected.build}"`);
  return bin;
}
