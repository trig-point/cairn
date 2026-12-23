#!/usr/bin/env node
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { REPOSITORY, archiveName, checksumLine, publicKeys } from "./archive-names.mts";
import { systemPowerShell } from "../packages/host-service/src/windows-powershell.ts";
import { launcherDigests, launcherHashes, launcherSource, withLauncherLock } from "../packages/cli/src/launcher-source.ts";
import { installRecordPath, pruneAfterUpgrade, readOldLauncher, refuseReleaseReplacement, releaseProcessQuery, type OldLauncher } from "../packages/cli/src/release-link.ts";
import { TOOL_ENVIRONMENT_BROADCAST_SOURCE } from "../packages/cli/src/setup-tool-registry.ts";
import { BOOTSTRAP_DEFER_LAUNCHER, BOOTSTRAP_LAUNCHER_CAPABILITY, HERDR_MANUAL_RESUME_EXIT_CODE, RELEASE_IO_CONCURRENCY, SOURCE_REVISION_INPUT_FILE_NAME } from "../packages/contract/src/config-values.ts";
import { CLI_ONLY_RECEIPT_WRITER, markReceipt, ownershipBefore, readReceipt, receiptPath, recordReceipt, type Ownership, type ReceiptItem } from "../packages/contract/src/install-receipt.ts";

type Run = (command: string, argumentsList: string[], interactive?: boolean, timeout?: number, cwd?: string, environment?: NodeJS.ProcessEnv) => Promise<{ code: number; output: string }>;
type DownloadFetch = (url: URL, options: RequestInit) => Promise<Response>;
type LauncherOptions = Readonly<{ checkout: string; node: string; git: string }>;
/** `downloads` is the public download base URL; without it the archive comes from the private GitHub release. */
export type BootstrapOptions = Readonly<{ ref?: string; setupArguments: string[]; launcherOnly?: LauncherOptions; cliOnly?: true; downloads?: string }>;
export type ReceiptEnvironment = Readonly<{ HOME?: string; LOCALAPPDATA?: string; USERPROFILE?: string; XDG_STATE_HOME?: string }>;
type CheckoutRuntime = ReceiptRuntime & Readonly<{
  source: string; home: string; tools: string; node: string; platform: string; gh?: string; git?: string; environment?: ReceiptEnvironment;
  setupRole?: "host" | "member";
  run: Run; say: (text: string) => void; log?: (line: string) => void; now?: () => number; signal?: AbortSignal;
  print?: (text: string) => void; fetch?: DownloadFetch;
}>;
type BuildRecord = Readonly<{ owner: "cairn-bootstrap"; mode?: "bootstrap" | "launcher-only"; checkout: string; head: string; lock: string; modules: string; binary: string; artifacts: string }>;
const OWNER = "cairn-bootstrap";
const RECEIPT_WRITER = "bootstrap";
const RELEASE_BUILD_RECORD = ".bootstrap-build.json";
const CLI_BINARY = join("packages", "cli", "dist", "bin.js");
const CONNECTOR_BINARY = join("packages", "connector", "dist", "bin.js");

type ReceiptRuntime = Readonly<{ environment?: ReceiptEnvironment; platform: string; home?: string; tools: string; cliOnly?: true }>;

const receiptWriter = (runtime: ReceiptRuntime) => runtime.cliOnly ? CLI_ONLY_RECEIPT_WRITER : RECEIPT_WRITER;

export function requireCliOnlyMember(runtime: Pick<ReceiptRuntime, "platform" | "environment" | "home">): void {
  if (runtime.platform !== "darwin") throw new Error("--cli-only requires macOS.");
  if (pathExists(installRecordPath(runtime.environment, runtime.home))) throw new Error("Cairn is already installed.");
}

// A caller that names no environment gets one built from its own folders, so a receipt never lands in the real home by accident.
function receiptEnvironment(runtime: ReceiptRuntime): ReceiptEnvironment {
  if (runtime.environment !== undefined) return runtime.environment;
  return runtime.platform === "win32" ? { LOCALAPPDATA: dirname(dirname(runtime.tools)) } : { ...runtime.home === undefined ? {} : { HOME: runtime.home } };
}

export async function markBootstrapReceipt(runtime: ReceiptRuntime, kind: "begin" | "end"): Promise<void> {
  await markReceipt(receiptEnvironment(runtime), runtime.platform as NodeJS.Platform, receiptWriter(runtime), kind);
}

export async function recordBootstrapWrite(runtime: ReceiptRuntime, item: ReceiptItem, ownership: Ownership): Promise<void> {
  await recordReceipt(receiptEnvironment(runtime), runtime.platform as NodeJS.Platform, receiptWriter(runtime), item, ownership);
}

/** Looks before the write, then records it; `ifAbsent` is "shared" for a folder that other programs also add files to. */
async function recordBootstrapPath(runtime: ReceiptRuntime, kind: "folder" | "file", path: string, ifAbsent?: "created" | "shared"): Promise<void> {
  await recordBootstrapWrite(runtime, { kind, path }, await ownershipBefore(path, ifAbsent));
}

export function parseBootstrapArguments(argumentsList: string[], publicDownloads?: string, callerDirectory = process.cwd()): BootstrapOptions {
  if (argumentsList[0] === "--cli-only") {
    const options = parseSetupArguments(argumentsList.slice(1), callerDirectory);
    if (options.setupArguments.length !== 0) throw new Error("--cli-only does not run setup.");
    return { ...options, cliOnly: true, downloads: options.downloads ?? downloadsBase(publicDownloads ?? readDownloadsDefault()) };
  }
  if (argumentsList.includes("--launcher-only")) return parseLauncherArguments(argumentsList, callerDirectory);
  const options = parseSetupArguments(argumentsList, callerDirectory);
  return options.downloads === undefined && options.ref === undefined
    ? { ...options, downloads: downloadsBase(publicDownloads ?? readDownloadsDefault()) } : options;
}

function parseSetupArguments(argumentsList: string[], callerDirectory: string): BootstrapOptions {
  let ref: string | undefined;
  let downloads: string | undefined;
  const setupArguments: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < argumentsList.length;) {
    const option = argumentsList[index++]!;
    if (seen.has(option)) throw new Error(`Use ${option} once.`);
    seen.add(option);
    if (option === "--restart-herdr" || option === "--print-admit-line") {
      setupArguments.push(option);
      continue;
    }
    if (!["--ref", "--join", "--answers", "--cloudflare-token-file", "--downloads"].includes(option)) throw new Error(`Unknown installer option: ${option}`);
    const value = requireOptionValue(option, argumentsList[index++]);
    if (option === "--ref") {
      if (!/^[a-f0-9]{40}$/u.test(value)) throw new Error("--ref requires a full commit SHA.");
      ref = value;
    } else if (option === "--downloads") downloads = downloadsBase(value);
    else setupArguments.push(option, option === "--answers" || option === "--cloudflare-token-file" ? resolve(callerDirectory, value) : value);
  }
  return { ...ref === undefined ? {} : { ref }, setupArguments, ...downloads === undefined ? {} : { downloads } };
}

function requireOptionValue(option: string, value: string | undefined): string {
  if (value === undefined || value.length === 0 || value.startsWith("--")) throw new Error(`${option} requires a value.`);
  return value;
}

function readDownloadsDefault(): string {
  try { return readFileSync(new URL("./bootstrap-downloads-url.txt", import.meta.url), "utf8").trim(); }
  catch (cause) { throw new Error("Source checkout: pass --downloads <url> or --ref <sha>.", { cause }); }
}

// Plain HTTP only on loopback, where traffic never leaves the host; the checksum still gates the archive either way.
function downloadsBase(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("--downloads requires an https URL."); }
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback)) || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new Error("--downloads requires an https URL.");
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/u, "");
}

function parseLauncherArguments(argumentsList: string[], callerDirectory: string): BootstrapOptions {
  const values = new Map<string, string>();
  for (let index = 0; index < argumentsList.length; index += 2) {
    const option = argumentsList[index];
    const value = argumentsList[index + 1];
    if (option === undefined || !["--launcher-only", "--node", "--git"].includes(option) || values.has(option)
      || value === undefined || value.length === 0 || value.startsWith("--")) {
      throw new Error("Use --launcher-only with absolute --node and --git paths.");
    }
    values.set(option, value);
  }
  const checkout = values.get("--launcher-only");
  const node = values.get("--node");
  const git = values.get("--git");
  if (checkout === undefined || node === undefined || git === undefined || !isAbsolute(node) || !isAbsolute(git)) {
    throw new Error("Use --launcher-only with absolute --node and --git paths.");
  }
  return { setupArguments: [], launcherOnly: { checkout: resolve(callerDirectory, checkout), node: realpathSync(node), git: realpathSync(git) } };
}

function pathExists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function digest(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
function quoteShell(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }
function quotePowerShell(value: string): string { return `'${value.replaceAll("'", "''")}'`; }

// The bare name would run whichever powershell.exe comes first on PATH; without a system directory the step is unverified.
function powerShell(): string {
  try { return systemPowerShell(); }
  catch (error) { throw new Error("Cannot verify powershell.exe.", { cause: error }); }
}

async function command(runtime: CheckoutRuntime, executable: string, argumentsList: string[], cwd?: string, timeout = 30_000): Promise<string> {
  const result = await runtime.run(executable, argumentsList, false, timeout, cwd);
  if (result.code !== 0) throw new Error(`Cannot verify ${executable}.`);
  return result.output.trim();
}

async function git(runtime: CheckoutRuntime, checkout: string, argumentsList: string[]): Promise<string> {
  return command(runtime, "git", ["-C", checkout, ...argumentsList]);
}

// GitHub populates the commit hash in source ZIPs using export-subst.
function archiveCommit(source: string): string | undefined {
  const path = join(source, "scripts", "bootstrap-source-commit.txt");
  const text = pathExists(path) ? readFileSync(path, "utf8").trim() : "";
  return /^[a-f0-9]{40}$/u.test(text) ? text : undefined;
}

async function checkoutStage(runtime: CheckoutRuntime, name: string, message: string, work: () => void | Promise<void>): Promise<void> {
  runtime.say(message);
  const now = runtime.now ?? (() => performance.now());
  const started = now(), timestamp = new Date().toISOString();
  let exit = "error";
  try {
    await work();
    exit = "0";
  } finally {
    runtime.log?.(`[timing] ${timestamp} exit=${exit} ms=${Math.round(now() - started)} bootstrap ${name}`);
  }
}

export async function selectCheckout(runtime: CheckoutRuntime, options: BootstrapOptions): Promise<{ checkout: string; head: string }> {
  if (options.launcherOnly !== undefined) {
    const checkout = options.launcherOnly.checkout;
    return { checkout: realpathSync(checkout), head: await git(runtime, checkout, ["rev-parse", "HEAD"]) };
  }
  const previous = readRecord(join(runtime.tools, "checkout.json"));
  if (previous?.mode === "launcher-only") throw new Error(`Launcher belongs to a release deploy: ${previous.checkout}`);
  const head = options.ref ?? archiveCommit(runtime.source) ?? (pathExists(join(runtime.source, ".git")) ? await git(runtime, runtime.source, ["rev-parse", "HEAD"]) : "");
  if (!/^[a-f0-9]{40}$/u.test(head)) throw new Error("Cannot determine the Cairn commit. Download the current copy and run again.");
  const releases = join(runtime.tools, "releases");
  const checkout = join(releases, `cairn-${head}`);
  if (pathExists(checkout) && lstatSync(checkout).isSymbolicLink()) throw new Error(`Conflicting installed archive: ${checkout}`);
  if (pathExists(checkout)) {
    const installed = realpathSync(checkout);
    const verified = previous?.checkout === installed ? previous : readRecord(join(installed, RELEASE_BUILD_RECORD));
    if (verified?.checkout === installed && verified.head === head && verified.artifacts === buildArtifacts(installed)
      && verified.binary === digest(join(installed, CLI_BINARY))) {
      runtime.say(`Cairn commit: ${head}`);
      return { checkout: installed, head };
    }
    refuseReleaseReplacement({ platform: runtime.platform, releases, release: checkout, recordPath: installRecordPath(runtime.environment, runtime.home) });
  }
  const name = archiveName(head);
  const stage = join(runtime.tools, `.cairn-archive-${randomBytes(4).toString("hex")}`);
  await recordBootstrapPath(runtime, "folder", stage);
  mkdirSync(stage, { mode: 0o700 });
  const recovery = { preserveRetired: false };
  try {
    await checkoutStage(runtime, "download", `Downloading Cairn ${head.slice(0, 8)}.`, async () => {
      if (options.downloads === undefined) {
        await checkPrivateRelease(runtime, head, name);
        await downloadPrivateRelease(runtime, head, name, stage);
      } else await downloadPublic(runtime, options.downloads, head, stage);
    });
    const archive = join(stage, name);
    await checkoutStage(runtime, "checksum", "Checking the download.", () => { verifyChecksum(archive, name); });
    const unpacked = join(stage, `cairn-${head}`);
    await checkoutStage(runtime, "unpack", "Unpacking.", async () => {
      const unpack = await runtime.run("tar", ["-xzf", archive, "-C", stage], false, 300_000);
      if (unpack.code !== 0) throw new Error("Cannot unpack the Cairn archive.");
    });
    await checkoutStage(runtime, "build verification", "Checking the build.", async () => {
      if (readFileSync(join(unpacked, SOURCE_REVISION_INPUT_FILE_NAME), "utf8").trim() !== head) throw new Error("Cairn archive commit does not match.");
      await verifyBuild(runtime, unpacked, head);
    });
    await recordBootstrapPath(runtime, "folder", releases);
    mkdirSync(releases, { recursive: true });
    await recordBootstrapWrite(runtime, { kind: "folder", path: checkout }, "created");
    const retired = join(stage, "retired");
    if (pathExists(checkout)) renameSync(checkout, retired);
    try { renameSync(unpacked, checkout); }
    catch (error) {
      restoreRetired(retired, checkout, recovery);
      throw error;
    }
    runtime.say(`Cairn commit: ${head}`);
    return { checkout: realpathSync(checkout), head };
  } finally { if (!recovery.preserveRetired) rmSync(stage, { recursive: true, force: true }); }
}

async function checkPrivateRelease(runtime: CheckoutRuntime, head: string, name: string): Promise<void> {
  const release = await runtime.run(runtime.gh ?? "gh", ["release", "view", `build-${head}`, "--repo", REPOSITORY, "--json", "assets"], false, 30_000);
  if (release.code !== 0) {
    if (/release not found|HTTP 404|Not Found/iu.test(release.output)) throw new Error("No archive for this commit. Download the current copy and run again.");
    throw new Error("Cannot check the Cairn archive. Check GitHub sign-in and the network, then run again.");
  }
  let assets: { name: string }[];
  try { assets = (JSON.parse(release.output) as { assets: { name: string }[] }).assets; }
  catch { throw new Error("Cannot check the Cairn archive. Check GitHub sign-in and the network, then run again."); }
  if (![name, `${name}.sha256`].every(expected => assets.some(asset => asset.name === expected))) {
    throw new Error("No archive for this commit. Download the current copy and run again.");
  }
}

async function downloadPrivateRelease(runtime: CheckoutRuntime, head: string, name: string, stage: string): Promise<void> {
  const download = await runtime.run(runtime.gh ?? "gh", ["release", "download", `build-${head}`, "--repo", REPOSITORY,
    "--pattern", name, "--pattern", `${name}.sha256`, "--dir", stage], false, 600_000);
  if (download.code !== 0) throw new Error("Cannot download the Cairn archive. Check the network and run again.");
}

/** Fetches the checksum, then the archive, from the publisher's public URLs; neither is trusted until verifyChecksum runs. */
const MAX_DOWNLOAD_REDIRECTS = 5;
const DOWNLOAD_REDIRECT_STATUSES = [301, 302, 303, 307, 308];

export async function fetchDownload(url: string, signal: AbortSignal, read: DownloadFetch = fetch): Promise<Response> {
  let current = new URL(url);
  for (let hops = 0; ; hops += 1) {
    const response = await read(current, { redirect: "manual", signal });
    const location = response.headers.get("location");
    if (!DOWNLOAD_REDIRECT_STATUSES.includes(response.status) || location === null) return response;
    await response.body?.cancel();
    const next = new URL(location, current);
    if (next.protocol !== "https:") throw new Error(`Download redirect requires HTTPS: ${next.href}`);
    if (hops >= MAX_DOWNLOAD_REDIRECTS) throw new Error(`Download exceeded ${MAX_DOWNLOAD_REDIRECTS} redirects: ${next.href}`);
    current = next;
  }
}

async function downloadPublic(runtime: CheckoutRuntime, base: string, head: string, stage: string): Promise<void> {
  const keys = publicKeys(head);
  for (const key of [keys.checksum, keys.archive]) {
    const url = `${base}/${key}`;
    const signal = AbortSignal.any([AbortSignal.timeout(600_000), ...runtime.signal === undefined ? [] : [runtime.signal]]);
    const failed = (error: unknown): Error => new Error(`Cannot download ${url}: ${networkReason(error)}`, { cause: error });
    const response = await fetchDownload(url, signal, runtime.fetch).catch((error: unknown) => { throw failed(error); });
    if (!response.ok || response.body === null) {
      // An unread error body holds its socket open, which keeps the bootstrap alive after it reports the error.
      await response.body?.cancel();
      throw new Error(response.status === 404 ? `No Cairn archive for this commit: ${url}` : `Cannot download ${url}: HTTP ${response.status}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer().catch((error: unknown) => { throw failed(error); }));
    const download = join(stage, basename(key));
    writeFileSync(download, bytes, { flag: "wx", mode: 0o600 });
  }
}

// fetch reports every network failure as "fetch failed" and puts the reason in its cause.
function networkReason(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message;
}

/** Refuses before anything is unpacked unless the checksum file is the builder's exact line for these bytes. */
function verifyChecksum(archive: string, name: string): void {
  const text = pathExists(`${archive}.sha256`) ? readFileSync(`${archive}.sha256`, "utf8") : "";
  const expected = /^([0-9a-f]{64}) {2}(\S+)\n$/u.exec(text);
  if (expected?.[2] !== name) throw new Error("Cairn archive checksum file is malformed.");
  const actual = checksumLine(readFileSync(archive), name);
  if (actual !== text) throw new Error(`Cairn archive checksum mismatch: expected ${expected[1]}, got ${actual.slice(0, 64)}.`);
}

function restoreRetired(retired: string, checkout: string, recovery: { preserveRetired: boolean }): void {
  if (!pathExists(retired)) return;
  try { renameSync(retired, checkout); }
  catch (cause) {
    recovery.preserveRetired = true;
    throw new Error(`Cannot restore the previous install. It remains at ${retired}`, { cause });
  }
}

function readRecord(path: string): BuildRecord | undefined {
  if (!pathExists(path)) return undefined;
  if (lstatSync(path).isSymbolicLink()) throw new Error(`Conflicting build record: ${path}`);
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof value !== "object" || value === null || !("owner" in value) || value.owner !== OWNER) throw new Error(`Conflicting build record: ${path}`);
  if ("mode" in value && value.mode !== "bootstrap" && value.mode !== "launcher-only") throw new Error("Malformed build record mode.");
  for (const key of ["checkout", "head", "lock", "modules", "binary", "artifacts"]) {
    if (!(key in value) || typeof value[key as keyof typeof value] !== "string") throw new Error("Malformed build record.");
  }
  return value as BuildRecord;
}

function symlinkArtifact(path: string, dist: string): string {
  try {
    const target = realpathSync.native(path);
    const targetPath = relative(dist, target);
    if (targetPath !== ".." && !targetPath.startsWith(`..${sep}`) && !isAbsolute(targetPath) && statSync(target).isFile()) {
      return `${readlinkSync(path)}\0${digest(target)}`;
    }
  } catch (cause) { throw new Error(`Conflicting build artifact: ${path}`, { cause }); }
  throw new Error(`Conflicting build artifact: ${path}`);
}

function buildArtifacts(checkout: string): string {
  const hash = createHash("sha256");
  function visit(directory: string, dist: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path, dist);
      else if (entry.isFile()) hash.update(path.slice(checkout.length)).update(digest(path));
      // The MCP build publishes server.mjs as a link to a versioned bundle.
      else if (entry.isSymbolicLink()) hash.update(path.slice(checkout.length)).update("\0symlink\0").update(symlinkArtifact(path, dist));
      else throw new Error(`Conflicting build artifact: ${path}`);
    }
  }
  for (const group of ["packages", "apps"]) {
    const directory = join(checkout, group);
    if (!pathExists(directory)) continue;
    for (const entry of readdirSync(directory).sort()) {
      const dist = join(directory, entry, "dist");
      if (pathExists(dist)) visit(dist, realpathSync.native(dist));
    }
  }
  return hash.digest("hex");
}

function writeAtomic(path: string, content: string, mode = 0o600): void {
  if (pathExists(path) && readFileSync(path, "utf8") === content) {
    if ((mode & 0o100) !== 0 && (statSync(path).mode & 0o100) === 0) chmodSync(path, statSync(path).mode | 0o100);
    return;
  }
  const stage = `${path}.${randomBytes(8).toString("hex")}`;
  try { writeFileSync(stage, content, { mode, flag: "wx" }); chmodSync(stage, mode); renameSync(stage, path); }
  finally { rmSync(stage, { force: true }); }
}

async function verifyBuild(runtime: CheckoutRuntime, checkout: string, head: string, mode: "bootstrap" | "launcher-only" = "bootstrap"): Promise<BuildRecord> {
  const recordPath = join(runtime.tools, "checkout.json");
  const previous = readRecord(recordPath);
  if (mode === "launcher-only" && previous !== undefined && previous.mode !== "launcher-only") {
    throw new Error(`Launcher belongs to a bootstrap install: ${previous.checkout}`);
  }
  const lockPath = join(checkout, "pnpm-lock.yaml");
  const modulesPath = join(checkout, "node_modules", ".modules.yaml");
  const binaryPath = join(checkout, CLI_BINARY);
  if (![lockPath, modulesPath, binaryPath, join(checkout, CONNECTOR_BINARY)].every(pathExists)) throw new Error(mode === "launcher-only"
    ? `Release build is not verified: ${checkout}` : "Checkout build is not verified; run the bootstrap.");
  // Antivirus scans can delay the first run of a freshly unpacked build.
  const help = await runtime.run(runtime.node, [binaryPath, "--help"], false, 300_000, checkout);
  if (help.code !== 0 || !help.output.includes("cairn ")) {
    if (previous === undefined || previous.checkout === checkout) rmSync(recordPath, { force: true });
    throw new Error(mode === "launcher-only" ? `Release build is not runnable: ${checkout}` : "Cannot run the built Cairn CLI; rerun the bootstrap.");
  }
  const record: BuildRecord = { owner: OWNER, mode, checkout, head, lock: digest(lockPath), modules: digest(modulesPath), binary: digest(binaryPath), artifacts: buildArtifacts(checkout) };
  if (!pathExists(runtime.tools)) await recordBootstrapPath(runtime, "folder", runtime.tools);
  mkdirSync(runtime.tools, { recursive: true, mode: 0o700 });
  return record;
}

async function writeBuildRecord(runtime: CheckoutRuntime, record: BuildRecord): Promise<void> {
  const recordPath = join(runtime.tools, "checkout.json");
  await recordBootstrapPath(runtime, "file", recordPath);
  writeAtomic(recordPath, JSON.stringify(record));
}

/**
 * The Windows launcher; CAIRN_LAUNCHER tells uninstall which cmd.exe still runs this file after Node exits.
 * PowerShell shows Node's SQLite ExperimentalWarning on stderr as an error block, so the launcher hides it.
 */
function cmdLauncher(node: string, script: string): string {
  return `@echo off\r\nsetlocal\r\nset "CAIRN_LAUNCHER=%~f0"\r\n"${node.replaceAll("%", "%%")}" --disable-warning=ExperimentalWarning "${script.replaceAll("%", "%%")}" %*\r\nexit /b %errorlevel%\r\n`;
}

function ownsLauncher(path: string, prior: Record<string, string[]>, platform: string): boolean {
  return lstatSync(path).isFile() && launcherDigests(prior, platform, path).includes(digest(path));
}

function retireOwnerLaunchers(platform: string, bin: string, name: string, prior: Record<string, string[]>): void {
  if (platform === "win32") return;
  for (const path of [join(bin, name), join(bin, `${name}.mjs`)]) {
    if (pathExists(path) && ownsLauncher(path, prior, platform)) rmSync(path);
  }
}

function launcherFiles(runtime: CheckoutRuntime, record: BuildRecord, bin: string, name: string, binary: string, sha256: string): [string, string][] {
  const script = join(bin, `${name}.mjs`);
  const shim = `#!/bin/sh\nexec ${quoteShell(runtime.node)} --disable-warning=ExperimentalWarning ${quoteShell(script)} "$@"\n`;
  const executable = runtime.platform === "win32" ? [`${name}.cmd`, cmdLauncher(runtime.node, script)] as const : [name, shim] as const;
  return [[script, launcherSource(record.checkout, name, binary, sha256)], [join(bin, executable[0]), executable[1]]];
}

const ownerName = "cairn-review-credential-owner";

function launcherCommands(runtime: CheckoutRuntime, record: BuildRecord, cliOnly: boolean): [string, string, string][] {
  const commands: [string, string, string][] = [["cairn", join(record.checkout, CLI_BINARY), record.binary]];
  if (cliOnly) return commands;
  const connector = join(record.checkout, CONNECTOR_BINARY);
  commands.push(["cairn-connector", connector, digest(connector)]);
  const credentialOwner = join(record.checkout, "packages", "critic-harness", "dist", "credential-owner.mjs");
  if ((runtime.platform === "darwin" || runtime.platform === "linux" || runtime.platform === "win32") && pathExists(credentialOwner)) {
    commands.push([ownerName, credentialOwner, digest(credentialOwner)]);
  }
  return commands;
}

function launcherBin(runtime: CheckoutRuntime): string {
  return runtime.platform === "win32" ? join(dirname(runtime.tools), "bin") : join(runtime.home, ".local", "bin");
}

async function installLauncher(runtime: CheckoutRuntime, record: BuildRecord, cliOnly = false, afterPublish?: () => Promise<void>): Promise<void> {
  const bin = launcherBin(runtime);
  const publish = () => publishLaunchers(runtime, record, bin, cliOnly);
  await (runtime.platform === "win32" ? withLauncherLock(runtime.tools, publish) : publish());
  await afterPublish?.();
  await persistPath(runtime, bin, cliOnly);
}

function planLaunchers(runtime: CheckoutRuntime, record: BuildRecord, bin: string, cliOnly: boolean) {
  const ownershipPath = join(runtime.tools, "launcher.json");
  if (pathExists(ownershipPath) && lstatSync(ownershipPath).isSymbolicLink()) throw new Error("Conflicting launcher ownership file.");
  const commands = launcherCommands(runtime, record, cliOnly);
  const expected = commands.flatMap(([name, binary, sha256]) => launcherFiles(runtime, record, bin, name, binary, sha256));
  const previous: unknown = pathExists(ownershipPath) ? JSON.parse(readFileSync(ownershipPath, "utf8")) : {};
  const prior = launcherHashes(previous);
  for (const [path] of expected) {
    if (pathExists(path) && !ownsLauncher(path, prior, runtime.platform)) throw new Error(`Conflicting launcher: ${path}`);
  }
  return { ownershipPath, commands, expected, prior };
}

async function publishLaunchers(runtime: CheckoutRuntime, record: BuildRecord, bin: string, cliOnly: boolean): Promise<void> {
  const { ownershipPath, commands, expected, prior } = planLaunchers(runtime, record, bin, cliOnly);
  await writeBuildRecord(runtime, record);
  if (!cliOnly && !commands.some(([name]) => name === ownerName)) {
    retireOwnerLaunchers(runtime.platform, bin, ownerName, prior);
  }
  await recordBootstrapPath(runtime, "folder", bin, runtime.platform === "win32" ? undefined : "shared");
  mkdirSync(bin, { recursive: true });
  for (const [path] of expected) await recordBootstrapPath(runtime, "file", path);
  const owned = Object.assign(Object.create(null) as Record<string, string[]>, cliOnly ? prior : {});
  for (const [path, text] of expected) owned[path] = [...new Set([...(pathExists(path) ? [digest(path)] : []), createHash("sha256").update(text).digest("hex")])];
  await recordBootstrapPath(runtime, "file", ownershipPath);
  writeAtomic(ownershipPath, JSON.stringify(owned));
  for (const [path, text] of expected) writeAtomic(path, text, 0o755);
  if (runtime.platform === "win32" && commands.some(([name]) => name === ownerName)) {
    for (const [path, text] of expected.filter(([path]) => basename(path).startsWith(ownerName + "."))) {
      if (!lstatSync(path).isFile() || readFileSync(path, "utf8") !== text) {
        throw new Error("Windows credential owner launcher could not be verified");
      }
    }
  }
}

async function persistPath(runtime: CheckoutRuntime, bin: string, cliOnly: boolean): Promise<void> {
  if (runtime.platform === "win32") {
    await windowsPath(runtime, bin);
  } else {
    const shell = await updateProfile(runtime, bin);
    const nonce = randomBytes(12).toString("hex");
    const nodeProof = `--import=data:text/javascript,${encodeURIComponent(`console.log('${nonce}<' + process.execPath + '>${nonce}')`)}`;
    const connector = cliOnly ? "''" : '"$(command -v cairn-connector)"';
    const proof = await command(runtime, shell, ["-l", "-i", "-c", `printf '\\n${nonce}<%s|%s|%s>${nonce}\\n' "$(command -v cairn)" ${connector} ${runtime.gh === undefined ? "''" : '"$(command -v gh)"'}; NODE_OPTIONS=${quoteShell(nodeProof)} cairn --help`]);
    const rows = proof.split("\n");
    if (rows.filter((row) => row === `${nonce}<${join(bin, "cairn")}|${cliOnly ? "" : join(bin, "cairn-connector")}|${runtime.gh ?? ""}>${nonce}`).length !== 1
      || rows.filter((row) => row === `${nonce}<${runtime.node}>${nonce}`).length !== 1) throw new Error("The login shell cannot resolve the Cairn tools.");
  }
}

async function updateProfile(runtime: CheckoutRuntime, bin: string): Promise<string> {
  if (bin.includes(":")) throw new Error("The launcher folder cannot contain a colon.");
  const shell = process.env.SHELL ?? "/bin/zsh";
  if (!isAbsolute(shell) || !["zsh", "bash"].includes(basename(shell))) throw new Error("Use zsh or bash for setup.");
  let directory = runtime.home;
  if (basename(shell) === "zsh") {
    const nonce = randomBytes(12).toString("hex");
    const result = await command(runtime, shell, ["-c", `printf '\\n${nonce}<%s>${nonce}\\n' "\${ZDOTDIR:-$HOME}"`]);
    const rows = result.split("\n").filter((row) => row.startsWith(`${nonce}<`) && row.endsWith(`>${nonce}`));
    if (rows.length !== 1) throw new Error("Cannot resolve ZDOTDIR.");
    directory = rows[0]!.slice(nonce.length + 1, -nonce.length - 1);
  }
  if (!isAbsolute(directory)) throw new Error("ZDOTDIR must be absolute.");
  const names = basename(shell) === "bash" ? [".bash_profile", ".bash_login", ".profile"] : [".zprofile"];
  const profile = names.map((name) => join(directory, name)).find(pathExists) ?? join(directory, names[0]!);
  if (pathExists(profile) && lstatSync(profile).isSymbolicLink()) throw new Error(`Conflicting profile symlink: ${profile}`);
  const text = pathExists(profile) ? readFileSync(profile, "utf8") : "";
  const directories = [...new Set([bin, dirname(runtime.node), ...(runtime.gh === undefined ? [] : [dirname(runtime.gh)])])];
  const line = `export PATH=${directories.map(quoteShell).join(":")}:"$PATH"`;
  if (!text.split("\n").includes(line)) {
    await recordBootstrapWrite(runtime, { kind: "line", path: profile, text: line }, "shared");
    writeAtomic(profile, `${text}${text.endsWith("\n") || text.length === 0 ? "" : "\n"}${line}\n`, pathExists(profile) ? statSync(profile).mode & 0o777 : 0o600);
  }
  return shell;
}

async function windowsPath(runtime: CheckoutRuntime, bin: string): Promise<void> {
  // The script reads and writes the registry in one start, so the segment is recorded before it; the folder is Cairn's own.
  await recordBootstrapWrite(runtime, { kind: "path-segment", segment: bin }, "shared");
  const entry = quotePowerShell(bin);
  await checkoutStage(runtime, "PATH registry update", "Updating user PATH.", async () => {
    await command(runtime, powerShell(), ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; $entry=${entry};
$key=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment');
try {
  $raw=[string]$key.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);
  $normalize={ param([string]$path) [Environment]::ExpandEnvironmentVariables($path).TrimEnd([char[]]'\\/').ToUpperInvariant() };
  $present=@($raw -split ';' | Where-Object { (& $normalize $_) -ceq (& $normalize $entry) }).Count -gt 0;
  $updated=if ($present) { $raw } elseif ([string]::IsNullOrEmpty($raw)) { $entry } else { $entry+';'+$raw };
  $machine=[Environment]::GetEnvironmentVariable('Path','Machine');
  $combined=[Environment]::ExpandEnvironmentVariables($machine+';'+$updated);
  if ($updated.Length -ge 32767 -or $combined.Length -ge 32767) { throw 'PATH would reach 32,767 characters' }
  if ($updated -cne $raw) { $key.SetValue('Path',$updated,[Microsoft.Win32.RegistryValueKind]::ExpandString) }
} finally { $key.Dispose() }`], undefined, 120_000);
  });
  await checkoutStage(runtime, "PATH environment broadcast", "Notifying Windows of PATH changes.", async () => {
    await command(runtime, powerShell(), ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; ${TOOL_ENVIRONMENT_BROADCAST_SOURCE}`]);
  });
  await checkoutStage(runtime, "PATH command proof", "Checking installed commands.", async () => {
    const proof = await command(runtime, powerShell(), ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; $env:Path=[Environment]::ExpandEnvironmentVariables([Environment]::GetEnvironmentVariable('Path','Machine')+';'+[Environment]::GetEnvironmentVariable('Path','User')); (Get-Command cairn.cmd -CommandType Application -ErrorAction Stop).Source; (Get-Command cairn-connector.cmd -CommandType Application -ErrorAction Stop).Source"]);
    if (proof.replaceAll("\r\n", "\n").toLowerCase() !== ["cairn.cmd", "cairn-connector.cmd"].map((name) => join(bin, name)).join("\n").toLowerCase()) throw new Error("The user PATH resolves another cairn command.");
  });
}

async function pruneOldReleases(runtime: CheckoutRuntime, checkout: string, previous: string | undefined, launcher: OldLauncher): Promise<void> {
  if (previous === undefined || previous === checkout) return;
  const listProcesses = async () => {
    const query = releaseProcessQuery(runtime.platform, powerShell);
    const result = await runtime.run(query.program, query.argumentList, false, 30_000, undefined, query.environment);
    if (result.code !== 0) throw new Error("Cannot list processes.");
    return result.output;
  };
  await checkoutStage(runtime, "old releases", "Checking old releases.", async () => {
    const lines = await pruneAfterUpgrade({ platform: runtime.platform, environment: { ...receiptEnvironment(runtime) }, home: runtime.home,
      tools: runtime.tools, bin: launcherBin(runtime), checkout, previous, launcher, listProcesses });
    lines.forEach(runtime.say);
  });
}

function legacyCompletion(path: string, head: string): string | undefined {
  if (!pathExists(path)) return undefined;
  const stamp = (JSON.parse(readFileSync(path, "utf8")) as { parts?: { agents?: { finishedAt?: string; build?: string } } } | null)?.parts?.agents;
  return stamp?.build === head && typeof stamp.finishedAt === "string" ? stamp.finishedAt : undefined;
}

async function runLegacySetup(runtime: CheckoutRuntime, head: string, setupArguments: string[], setup: () => Promise<number>): Promise<number> {
  // Legacy Windows hosts can repoint the launcher and prune its old release before setup finishes.
  if (runtime.platform === "win32" && runtime.setupRole !== "member") {
    throw new Error("This release cannot defer Windows host launcher updates. Rerun install.ps1 with a newer release.");
  }
  if (runtime.platform === "win32" && (!setupArguments.includes("--join") || setupArguments.includes("--answers"))) {
    throw new Error("For this Windows release, rerun install.ps1 with --join and omit --answers.");
  }
  const home = runtime.environment?.HOME || runtime.environment?.USERPROFILE || runtime.home;
  const stampPath = join(dirname(installRecordPath({ ...runtime.environment, HOME: home }, home)), "setup-parts.json");
  const priorCompletion = legacyCompletion(stampPath, head);
  const code = await setup();
  if (code !== 0) return code;
  // Older setup can exit zero when the user declines. Only a new completion stamp proves it finished.
  const stamp = legacyCompletion(stampPath, head);
  if (stamp !== undefined && stamp !== priorCompletion) return 0;
  runtime.say("Setup did not finish. Rerun the installer.");
  return 3;
}

async function runStagedSetup(runtime: CheckoutRuntime, record: BuildRecord, setupArguments: string[]): Promise<{ code: number; deferred: boolean }> {
  const { checkout } = record;
  const bin = launcherBin(runtime);
  planLaunchers(runtime, record, bin, false);
  const hadLauncher = pathExists(join(bin, runtime.platform === "win32" ? "cairn.cmd" : "cairn"))
    && pathExists(join(bin, "cairn.mjs"));
  // A later setup failure can leave services using this release, so retries must verify it in place.
  writeAtomic(join(checkout, RELEASE_BUILD_RECORD), JSON.stringify(record));
  const entry = join(checkout, CLI_BINARY);
  const args = ["--disable-warning=ExperimentalWarning", entry, "setup"];
  const environment = { [BOOTSTRAP_DEFER_LAUNCHER]: "1", ...(runtime.platform === "win32" ? { UV_THREADPOOL_SIZE: String(RELEASE_IO_CONCURRENCY) } : {}) };
  const help = await runtime.run(runtime.node, [...args, "--help"], false, 300_000, checkout, environment);
  if (help.code !== 0) throw new Error(`Cannot run setup from ${checkout}.`);
  const deferred = help.output.split(/\r?\n/u).includes(BOOTSTRAP_LAUNCHER_CAPABILITY);
  const setup = async () => {
    const { code } = await runtime.run(runtime.node, [...args, ...setupArguments], true, 3_600_000, checkout, environment);
    if (code !== 0 && code !== HERDR_MANUAL_RESUME_EXIT_CODE && !hadLauncher) await printPartialInstallHint(runtime, entry);
    return code;
  };
  return { code: await (deferred ? setup() : runLegacySetup(runtime, record.head, setupArguments, setup)), deferred };
}

async function printPartialInstallHint(runtime: CheckoutRuntime, entry: string): Promise<void> {
  if (!existsSync(installRecordPath(runtime.environment, runtime.home))) {
    const path = receiptPath(receiptEnvironment(runtime), runtime.platform as NodeJS.Platform);
    const receipt = path === undefined ? undefined : await readReceipt(path).catch(() => undefined);
    if (!receipt?.entries.some(receiptEntry => receiptEntry.ownership !== "pre-existing")) return;
  }
  const windows = runtime.platform === "win32";
  const quote = windows ? quotePowerShell : quoteShell;
  const print = runtime.print ?? ((text: string) => process.stdout.write(text));
  print(`To remove this partial install, run:\n${windows ? "& " : ""}${quote(runtime.node)} --disable-warning=ExperimentalWarning ${quote(entry)} uninstall\n`);
}

export async function prepareCheckout(runtime: CheckoutRuntime, options: BootstrapOptions): Promise<number> {
  if (options.cliOnly) {
    requireCliOnlyMember(runtime);
    runtime = { ...runtime, cliOnly: true };
  }
  const launcherOnly = options.launcherOnly;
  if (launcherOnly !== undefined) {
    runtime = { ...runtime, source: launcherOnly.checkout, node: launcherOnly.node, git: launcherOnly.git };
  }
  if (![runtime.source, runtime.home, runtime.tools, runtime.node, ...(runtime.gh === undefined ? [] : [runtime.gh])].every((path) => isAbsolute(path))) throw new Error("Bootstrap paths must be absolute.");
  const gitExecutable = runtime.git ?? (await command(runtime, runtime.platform === "win32" ? "where.exe" : "/usr/bin/which", ["git"])).split(/\r?\n/u)[0];
  if (gitExecutable === undefined || !isAbsolute(gitExecutable)) throw new Error("Cannot locate Git.");
  const gitVersion = await runtime.run(gitExecutable, ["--version"], false, 30_000);
  if (gitVersion.code !== 0 || !gitVersion.output.startsWith("git version ")) throw new Error("Cannot verify Git version.");
  const original = runtime;
  runtime = { ...runtime, git: gitExecutable, run: (program, ...argumentsList) => original.run(program === "git" ? gitExecutable : program, ...argumentsList) };
  const previous = launcherOnly === undefined ? readRecord(join(runtime.tools, "checkout.json"))?.checkout : undefined;
  const { checkout, head } = await selectCheckout(runtime, options);
  // Release deploys use the bootstrap launcher without rebuilding or repeating setup.
  const record = await verifyBuild(runtime, checkout, head, launcherOnly === undefined ? "bootstrap" : "launcher-only");
  let deferred = false;
  let exitCode = 0;
  if (launcherOnly === undefined && !options.cliOnly) {
    const result = await runStagedSetup(runtime, record, options.setupArguments);
    if (result.code !== 0 && result.code !== HERDR_MANUAL_RESUME_EXIT_CODE) return result.code;
    ({ code: exitCode, deferred } = result);
  }
  const finalize = deferred && runtime.platform === "win32"
    ? () => checkoutStage(runtime, "launcher release", "Recording the launcher release.", async () => {
      const result = await runtime.run(runtime.node, ["--disable-warning=ExperimentalWarning", join(checkout, CLI_BINARY), "setup"], false, 300_000, checkout,
        { [BOOTSTRAP_DEFER_LAUNCHER]: "published" });
      if (result.output.trim() !== "") runtime.say(result.output.trim());
      if (result.code !== 0) throw new Error(`Cannot finalize the launcher release (exit ${result.code}). Rerun the installer.`);
    }) : undefined;
  // Read before the launcher is rewritten: it names what `cairn` ran until now, and since when.
  const launcher = readOldLauncher(join(launcherBin(runtime), "cairn.mjs"));
  await installLauncher(runtime, record, options.cliOnly, finalize);
  if (launcherOnly === undefined) await pruneOldReleases(runtime, record.checkout, previous, launcher);
  await markBootstrapReceipt(runtime, "end");
  return exitCode;
}
