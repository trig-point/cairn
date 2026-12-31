import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { open, readdir, readFile, rename, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { buildProofName, type BuildProof } from "./build-proof.ts";
import { archiveName, bootstrapName, BOOTSTRAP_URL_FILE_NAME, BUILD_CAPABILITIES_FILE, BUILD_UPLOADER, BUILDS_TAG,
  GITHUB_API_ORIGIN, GITHUB_WEB_ORIGIN, SOURCE_REVISION_INPUT_FILE_NAME } from "./config-values.ts";
import { absentBuildFiles, checkedProof, commitCountOf, releaseAssetSize, releaseFiles, uploadedBy } from "./proven-build.ts";

const RELEASE_TIMEOUT_MS = 5 * 60_000;
// scripts/host-deploy-go.mts owns the transfer deadline (BUILD_TRANSFER_TIMEOUT_MS).
const ARCHIVE_TIMEOUT_MS = 15 * 60_000;
const RELEASE_READ_LIMIT_BYTES = 16 * 1024 * 1024;
const PARTIAL_NAME = /^\.cairn-host-update-([1-9]\d{0,9})-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.part$/u;
const runProgram = promisify(execFile);

type HostPaths = Readonly<{ installedReleaseRoot: string; managedHerdrPath: string; privateDirectory: string }>;
type DownloadIo = Readonly<{
  request?: (url: string, init: RequestInit) => Promise<Response>;
  schedule?: (step: () => void, delayMs: number) => () => void;
  readHerdr?: (program: string) => Promise<string>;
}>;

function scheduleTimeout(step: () => void, delayMs: number): () => void {
  const timer = setTimeout(step, delayMs);
  return () => clearTimeout(timer);
}

async function withDeadline<Value>(schedule: NonNullable<DownloadIo["schedule"]>, name: string, timeout: number,
  work: (signal: AbortSignal) => Promise<Value>): Promise<Value> {
  const controller = new AbortController();
  const cancel = schedule(() => controller.abort(new Error(`${name} timed out`)), timeout);
  try {
    return await work(controller.signal);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") controller.signal.throwIfAborted();
    throw error;
  } finally {
    cancel();
    controller.abort();
  }
}

async function installedRelease(root: string) {
  try {
    const [revision, stamp, capabilities] = await Promise.all([
      readFile(join(root, SOURCE_REVISION_INPUT_FILE_NAME), "utf8"), readFile(join(root, BOOTSTRAP_URL_FILE_NAME), "utf8"),
      readFile(join(root, BUILD_CAPABILITIES_FILE), "utf8"),
    ]);
    const commit = revision.trim();
    const address = new URL(stamp.trim());
    const repository = /^\/([\w-]+\/[\w.-]+)\/releases\/download\//u.exec(address.pathname)?.[1];
    const downloads = `${GITHUB_WEB_ORIGIN}/${repository}/releases/download/${BUILDS_TAG}`;
    const commitCount = commitCountOf(capabilities, commit);
    buildProofName(commit);
    if (repository === undefined || stamp.trim() !== `${downloads}/${bootstrapName(commit)}` || commitCount === null) {
      throw new Error("The release stamps must name the installed build and its public download address");
    }
    return { repository, downloads, commitCount };
  } catch (error) {
    throw new Error("Installed release could not be verified", { cause: error });
  }
}

async function herdrVersion(program: string, read: NonNullable<DownloadIo["readHerdr"]>): Promise<string> {
  try {
    if (!isAbsolute(program)) throw new Error("The managed Herdr path must be absolute");
    const version = /^herdr (\d+\.\d+\.\d+)$/u.exec((await read(program)).trim())?.[1];
    if (version === undefined) throw new Error("Herdr returned no version");
    return version;
  } catch (error) {
    throw new Error("Managed Herdr version could not be read", { cause: error });
  }
}

async function readHerdr(program: string): Promise<string> {
  const { stdout } = await runProgram(program, ["--version"], { timeout: RELEASE_TIMEOUT_MS, windowsHide: true });
  return stdout;
}

async function fetchBody(request: NonNullable<DownloadIo["request"]>, url: string, signal: AbortSignal, accept?: string): Promise<Readable> {
  const response = await request(url, { signal, ...(accept === undefined ? {} : { headers: { accept } }) });
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    throw new Error(`Could not download ${url} (HTTP ${response.status})`);
  }
  return Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0], { signal });
}

async function readReleaseBytes(body: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > RELEASE_READ_LIMIT_BYTES) throw new Error("Release metadata is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function processIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    process.emitWarning(error as Error);
    return false;
  }
}

async function removeAbandonedDownloads(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const owner = PARTIAL_NAME.exec(entry.name)?.[1];
    if (!entry.isFile() || owner === undefined || Number(owner) > 0x7fff_ffff || !processIsGone(Number(owner))) continue;
    try { await unlink(join(directory, entry.name)); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") process.emitWarning(error as Error);
    }
  }
}

async function archiveMatches(path: string, size: number, digest: string, signal: AbortSignal): Promise<boolean> {
  const file = await open(path, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "EBUSY" || error.code === "EPERM" || error.code === "EACCES") return error;
    throw error;
  });
  if (file instanceof Error) return false;
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.size !== size) return false;
    const hash = createHash("sha256");
    let read = 0;
    for await (const chunk of file.createReadStream({ signal, end: size }) as AsyncIterable<Buffer>) {
      read += chunk.byteLength;
      hash.update(chunk);
    }
    return read === size && `sha256:${hash.digest("hex")}` === digest;
  } finally {
    await file.close();
  }
}

async function saveArchive(getBody: () => Promise<Readable>, partial: string, path: string, size: number, digest: string, signal: AbortSignal): Promise<void> {
  const hash = createHash("sha256");
  let received = 0;
  const checkBytes = new Transform({ transform(chunk: Buffer, _encoding, done) {
    received += chunk.byteLength;
    if (received > size) { done(new Error("Archive is larger than its listed size")); return; }
    hash.update(chunk);
    done(null, chunk);
  } });
  const file = await open(partial, "wx", 0o600);
  try {
    await pipeline(await getBody(), checkBytes, file.createWriteStream(), { signal });
    if (received !== size) throw new Error("Archive is smaller than its listed size");
    if (`sha256:${hash.digest("hex")}` !== digest) throw new Error("Archive digest does not match the verified proof and release list");
    signal.throwIfAborted();
    await rename(partial, path);
  } catch (error) {
    try {
      try { await file.close(); } finally { await unlink(partial); }
    } catch (cleanupError) {
      throw new AggregateError([error], "Partial archive could not be removed", { cause: cleanupError });
    }
    throw error;
  }
}

/** The paths come from the host's runner. The request identifies the build and its expected proof. */
export async function downloadProvenBuild(target: Readonly<{ commit: string; proofDigest: string }>, paths: HostPaths,
  io: DownloadIo = {}): Promise<{ proof: BuildProof; archivePath: string }> {
  const proofName = buildProofName(target.commit);
  const name = archiveName(target.commit);
  const installed = await installedRelease(paths.installedReleaseRoot);
  const request = io.request ?? fetch;
  const schedule = io.schedule ?? scheduleTimeout;
  const { proof, size, digest } = await withDeadline(schedule, "Build proof download", RELEASE_TIMEOUT_MS, async signal => {
    const list = await fetchBody(request, `${GITHUB_API_ORIGIN}/repos/${installed.repository}/releases/tags/${BUILDS_TAG}`, signal, "application/vnd.github+json");
    const files = uploadedBy(releaseFiles(JSON.parse((await readReleaseBytes(list)).toString("utf8"))), BUILD_UPLOADER);
    const proofFile = files.find(file => file.name === proofName);
    if (proofFile === undefined) throw new Error("Build proof is missing from the configured uploader");
    const missing = absentBuildFiles(files, target.commit);
    if (missing.length > 0) throw new Error(`Build files are missing from the configured uploader: ${missing.join(", ")}`);
    const bytes = await readReleaseBytes(await fetchBody(request, `${installed.downloads}/${proofName}`, signal));
    const proofDigest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (proofDigest !== target.proofDigest) throw new Error("Build proof digest changed");
    const proof = checkedProof(proofFile, files, bytes.toString("utf8"), proofDigest);
    if (proof.commitCount <= installed.commitCount) throw new Error("Build must be newer than the installed release");
    const archive = files.find(file => file.name === name);
    const size = releaseAssetSize(archive?.size);
    if (size === undefined || !archive?.digest) throw new Error("Archive has no valid listed size and digest");
    return { proof, size, digest: archive.digest };
  });
  if (proof.needs.node !== process.versions.node) throw new Error(`Build needs Node ${proof.needs.node}, installed runner uses ${process.versions.node}`);
  const herdr = await herdrVersion(paths.managedHerdrPath, io.readHerdr ?? readHerdr);
  if (proof.needs.herdr !== herdr) throw new Error(`Build needs Herdr ${proof.needs.herdr}, managed Herdr is ${herdr}`);
  const archivePath = join(paths.privateDirectory, name);
  await withDeadline(schedule, "Archive download", ARCHIVE_TIMEOUT_MS, async signal => {
    await removeAbandonedDownloads(paths.privateDirectory);
    if (await archiveMatches(archivePath, size, digest, signal)) return;
    signal.throwIfAborted();
    const partial = join(paths.privateDirectory, `.cairn-host-update-${process.pid}-${randomUUID()}.part`);
    await saveArchive(() => fetchBody(request, `${installed.downloads}/${name}`, signal), partial, archivePath, size, digest, signal);
  });
  return { proof, archivePath };
}
