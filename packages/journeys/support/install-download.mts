// Fetches what a person downloads for the selected build, so install runs start from the published bundle, not the checkout.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { RELEASE_DOWNLOADS, bootstrapKeys, buildPlace, publicKeys } from "../../../scripts/archive-names.mts";

export type PublishedBuild = { build: string; downloads: string };
type Unpack = (archive: string, into: string) => Promise<void>;

export function captureCommandOutput(stdout: Readable, stderr: Readable) {
  const output: Buffer[] = [], standardOutput: Buffer[] = [];
  stdout.on("data", (chunk: Buffer) => { standardOutput.push(chunk); output.push(chunk); });
  stderr.on("data", (chunk: Buffer) => { output.push(chunk); });
  return () => ({ stdout: Buffer.concat(standardOutput).toString("utf8"), output: Buffer.concat(output).toString("utf8") });
}

/** How a command ended and what it printed. If it couldn't start or was stopped, its error carries that output as `privateOutput`. */
export function commandEnd(child: ChildProcessByStdio<Writable | null, Readable, Readable>): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; output: string }> {
  const captured = captureCommandOutput(child.stdout, child.stderr);
  return new Promise((resolveEnd, reject) => {
    child.once("error", error => reject(Object.assign(error, { privateOutput: captured().output })));
    child.once("close", (code, signal) => resolveEnd({ code, signal, ...captured() }));
  });
}

export function redactStageError(message: string, token?: string): string {
  return token ? message.replaceAll(token, "[REDACTED]") : message;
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

/** The hosts a release download may redirect to: the current asset host and the one GitHub used before it. */
export const RELEASE_ASSET_HOSTS: readonly string[] = ["release-assets.githubusercontent.com", "objects.githubusercontent.com"];
const DOWNLOAD_TIMEOUT_MS = 600_000;

const redirected = (response: Response) => response.status >= 300 && response.status < 400;

/** Fetches one published file. Only a release download may redirect, once, and only to a GitHub asset host over HTTPS. */
export async function fetchPublishedFile(url: string, request: typeof fetch = fetch): Promise<Response> {
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const response = await request(url, { redirect: "manual", signal });
  if (!redirected(response)) return response;
  await response.body?.cancel();
  const location = URL.parse(response.headers.get("location") ?? "", url);
  if (!url.startsWith(`${RELEASE_DOWNLOADS}/`) || location?.protocol !== "https:" || !RELEASE_ASSET_HOSTS.includes(location.host)) {
    throw new Error(`Published download redirect refused: ${url} (HTTP ${response.status})`);
  }
  const asset = await request(location.href, { redirect: "manual", signal });
  if (!redirected(asset)) return asset;
  await asset.body?.cancel();
  throw new Error(`Published download redirected twice: ${url} (HTTP ${asset.status})`);
}

/** The digest a `.sha256` file holds, refused unless it is one `sha256sum` line naming `name`. */
export function publishedDigest(text: string, name: string, source: string): string {
  const line = /^([0-9a-f]{64}) {2}(\S+)\n?$/u.exec(text);
  if (line?.[2] !== name) throw new Error(`Published checksum is malformed or names another file: ${source}`);
  return line[1]!;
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
  const place = buildPlace(selected.downloads, selected.build);
  const keys = kind === "bootstrap" ? bootstrapKeys(selected.build, place) : publicKeys(selected.build, place), name = basename(keys.archive);
  const get = async (key: string) => {
    const url = `${selected.downloads}/${key}`;
    const response = await fetchPublishedFile(url, request);
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(`Published ${kind} download failed: ${url} (HTTP ${response.status})`); }
    return response.body;
  };
  const expected = publishedDigest(await new Response(await get(keys.checksum)).text(), name, keys.checksum);
  const folder = join(directory, `${kind}-${selected.build}`);
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const archive = join(folder, name), digest = createHash("sha256"), file = await open(archive, "wx", 0o600);
  try { for await (const chunk of await get(keys.archive)) { digest.update(chunk); await file.writeFile(chunk); } }
  finally { await file.close(); }
  const actual = digest.digest("hex");
  if (actual !== expected) { await rm(folder, { recursive: true, force: true }); throw new Error(`Published ${kind} checksum failed for ${name}: expected ${expected}, got ${actual}`); }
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
