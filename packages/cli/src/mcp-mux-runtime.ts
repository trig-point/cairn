import { requireNoMemberHandoff } from "./member-handoff-guard.ts";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, link, unlink, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, dirname } from "node:path";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { assertRunLockHeld, protectInstallLock, tryTakeRunLock, type RunLock } from "@cairn/host-service";
import { MCP_MUX_ASSETS, MCP_MUX_RELEASE, MCP_MUX_VERSION } from "./mcp-mux-pin.ts";

export class MuxPreparationError extends Error {
  public readonly code: string;
  public constructor(code: string) { super(`mcp-mux ${MCP_MUX_VERSION}: ${code}`); this.code = code; }
}

export type MuxContext = Readonly<{
  environment: ConfigEnvironment;
  platform: NodeJS.Platform;
  architecture: string;
}>;

function qualify(context: MuxContext): void {
  if (context.platform !== "darwin" || context.architecture !== "arm64") throw new MuxPreparationError("platform-unqualified");
}

export function pinnedMuxPath(context: MuxContext): string {
  qualify(context);
  const home = context.environment.HOME;
  if (home === undefined || !isAbsolute(home)) throw new MuxPreparationError("home-invalid");
  return join(home, ".local/share/cairn/tools/mcp-mux", MCP_MUX_VERSION, "darwin-arm64/mcp-mux");
}

async function ownedDirectory(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (!metadata.isDirectory() || metadata.uid !== process.getuid?.() || (metadata.mode & 0o022) !== 0) {
    throw new MuxPreparationError("directory-unsafe");
  }
}

async function pinDirectory(context: MuxContext, create: boolean): Promise<string> {
  const target = pinnedMuxPath(context);
  const home = context.environment.HOME!;
  await ownedDirectory(home);
  let directory = home;
  for (const component of [".local", "share", "cairn", "tools", "mcp-mux", MCP_MUX_VERSION, "darwin-arm64"]) {
    directory = join(directory, component);
    if (create) {
      try { await mkdir(directory, { mode: 0o700 }); }
      catch (error) { if (!hasCode(error, "EEXIST")) throw error; }
    }
    await ownedDirectory(directory);
  }
  return target;
}

export function muxInstallLockPath(context: MuxContext): string {
  return resolveHostInstallPaths(context.environment, "mcp-mux").lockPath;
}

export async function takeMuxInstallLock(context: MuxContext, held?: RunLock): Promise<RunLock> {
  pinnedMuxPath(context);
  const lockPath = muxInstallLockPath(context);
  const directory = dirname(lockPath);
  if (held === undefined) await mkdir(directory, { recursive: true, mode: 0o700 });
  await ownedDirectory(directory);
  if (await realpath(directory) !== directory) throw new MuxPreparationError("lock-directory-unsafe");
  try { await checkRegularFile(lockPath); }
  catch (error) { if (held !== undefined || !hasCode(error, "ENOENT")) throw error; }
  if (held !== undefined) {
    assertRunLockHeld(held, lockPath);
    await requireNoMemberHandoff(context.environment);
    return held;
  }
  const attempt = await tryTakeRunLock(lockPath, "configure MCP");
  if (attempt.kind !== "held") throw new MuxPreparationError(attempt.kind === "busy" ? "install-running" : "install-lock-failed");
  try { await requireNoMemberHandoff(context.environment); await protectInstallLock(lockPath); }
  catch (error) { attempt.lock.release(); throw error; }
  return attempt.lock;
}

/** The publication lock a deploy holds from the first release swap through the corpus restart receipt. */
export async function withCorpusPublicationLock<Result>(context: MuxContext, body: (lock: RunLock) => Promise<Result>): Promise<Result> {
  const lock = await takeMuxInstallLock(context);
  try { return await body(lock); } finally { lock.release(); }
}

async function checkRegularFile(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink()) throw new MuxPreparationError("target-symlink");
  if (!metadata.isFile()) throw new MuxPreparationError("target-nonregular");
  if (metadata.uid !== process.getuid?.()) throw new MuxPreparationError("target-foreign-owner");
}

async function verifyHandle(handle: FileHandle): Promise<void> {
  const metadata = await handle.stat();
  if (!metadata.isFile()) throw new MuxPreparationError("target-nonregular");
  if (metadata.uid !== process.getuid?.()) throw new MuxPreparationError("target-foreign-owner");
  const bytes = await handle.readFile();
  if (bytes.length === 0) throw new MuxPreparationError("bytes-empty");
  if (createHash("sha256").update(bytes).digest("hex") !== MCP_MUX_ASSETS["darwin/arm64"].sha256) {
    throw new MuxPreparationError("checksum-mismatch");
  }
}

export async function verifyPinnedMux(context: MuxContext): Promise<string> {
  const target = pinnedMuxPath(context);
  await pinDirectory(context, false).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) throw new MuxPreparationError("pin-missing");
    throw error;
  });
  await checkRegularFile(target).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) throw new MuxPreparationError("pin-missing");
    throw error;
  });
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    await verifyHandle(handle);
    const mode = (await handle.stat()).mode;
    if ((mode & 0o100) === 0 || (mode & 0o022) !== 0) throw new MuxPreparationError("pin-not-executable");
  } finally { await handle.close(); }
  return target;
}

// 32 MiB leaves room above the 7.6 MiB release while bounding disk use.
const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;

async function downloadResponse(signal: AbortSignal): Promise<Response> {
  let response: Response;
  // SHA-256 pins the bytes regardless of which host serves a redirect.
  try { response = await fetch(`${MCP_MUX_RELEASE}${MCP_MUX_ASSETS["darwin/arm64"].asset}`, { signal, redirect: "follow" }); }
  catch { throw new MuxPreparationError(signal.aborted ? "download-timeout" : "download-unavailable"); }
  if (!response.ok) throw new MuxPreparationError("download-http-error");
  return response;
}

async function download(handle: FileHandle): Promise<void> {
  const signal = AbortSignal.timeout(30_000);
  const response = await downloadResponse(signal);
  if (response.body === null) throw new MuxPreparationError("bytes-empty");
  const reader = response.body.getReader();
  let byteCount = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      byteCount += chunk.value.byteLength;
      if (byteCount > MAX_DOWNLOAD_BYTES) throw new MuxPreparationError("download-too-large");
      await handle.writeFile(chunk.value);
    }
  } catch (error) {
    void reader.cancel().catch(() => { /* Preserve the download refusal if cancellation fails. */ });
    if (error instanceof MuxPreparationError) throw error;
    throw new MuxPreparationError(signal.aborted ? "download-timeout" : "download-interrupted");
  }
  finally { reader.releaseLock(); }
}

async function publish(target: string): Promise<void> {
  const staging = `${target}.${randomUUID()}.tmp`;
  const handle = await open(staging, "wx+", 0o600);
  try {
    await download(handle);
    // Reopen at offset zero before hashing the staged bytes.
    const candidate = await open(staging, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { await verifyHandle(candidate); } finally { await candidate.close(); }
    await handle.chmod(0o700);
    await handle.sync();
    // A hard link publishes atomically without replacing a target created during download.
    await link(staging, target);
  } finally { await handle.close(); await unlink(staging); }
}

/** The caller must hold the installation's install-lock.db through preparation and registration. */
export async function preparePinnedMux(context: MuxContext): Promise<string> {
  const target = await pinDirectory(context, true);
  try { await lstat(target); }
  catch (error) { if (!hasCode(error, "ENOENT")) throw error; await publish(target); }
  return await verifyPinnedMux(context);
}

/** The caller must hold the installation's install-lock.db through reset. */
export async function resetPinnedMux(context: MuxContext): Promise<void> {
  const target = pinnedMuxPath(context);
  await verifyPinnedMux(context);
  await unlink(target);
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
