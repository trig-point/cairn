import { createHash } from "node:crypto";
import { access, lstat, readdir, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CairnConfig, ConfigEnvironment } from "@cairn/contract/config";
import { requireCorpusDataPath, resolveConfigFilePath } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { assertCorpusRootIdentity } from "@cairn/corpus-core";
import type { CorpusConfig } from "@cairn/corpus-core/corpus-write-guard";
import { absentPathIdentity, requireProgram } from "./corpus-files.ts";
import { verifyPinnedMux } from "./mcp-mux-runtime.ts";
import { MCP_MUX_ASSETS } from "./mcp-mux-pin.ts";
import { probeNodeVersion, type NodeVersionProbe } from "./node-version.ts";

export class CorpusLaunchError extends Error {
  public readonly exitCode = 1;
}

export type LaunchIdentity = Readonly<{ namespaceId: string; installIdentity: string; environmentRevision: string }>;
export type CorpusInvocation = Readonly<{ command: string; args: readonly string[]; env: Readonly<Record<string, string>>; cwd?: string }>;
export type OwnedCorpusDefinition = LaunchIdentity & Readonly<{
  version: 1; scope: "user"; name: "cairn-corpus"; namespace: string; launchDigest: string; pinDigest: string;
  environment: Readonly<Record<string, string>>; prefix: readonly string[]; registration: CorpusInvocation;
}>;
export type CorpusLaunchInputs = Readonly<{
  installationBase: string; releaseSlot: string; environment: ConfigEnvironment & Readonly<Record<string, string | undefined>>; config: CairnConfig;
  publisher: CorpusConfig; uid: number; dbPath?: string; disableDense?: "0" | "1"; embedInitTimeoutMs?: number;
  knownNamespaces?: readonly LaunchIdentity[];
  probeNodeVersion?: NodeVersionProbe;
  platform?: NodeJS.Platform;
  architecture?: string;
}>;

// v0.31.0: serverid.go:272-301, daemon.go:316,1365-1377, handoff_socket_unix.go:18-24.
// Reserve the signed 64-bit suffix, PID and timestamp widths; Darwin binds at most 103 bytes.
export function preflightCorpusSockets(home: string): Readonly<{ daemon: number; owner: number; handoff: number }> {
  if (!isAbsolute(home) || home.includes("\0")) throw new CorpusLaunchError("Corpus HOME is invalid");
  const baseBytes = Buffer.byteLength(home) + 13;
  const lengths = { daemon: baseBytes + 22, owner: baseBytes + 65, handoff: baseBytes + 63 };
  for (const [endpoint, length] of Object.entries(lengths)) {
    if (length > 103) throw new CorpusLaunchError(`Corpus ${endpoint} socket needs ${length} bytes (limit 103)`);
  }
  return lengths;
}

export function assertNamespaceAvailable(identity: LaunchIdentity, known: readonly LaunchIdentity[]): void {
  for (const candidate of [identity, ...known]) {
    if (!hexDigest(candidate.namespaceId, 8) || !hexDigest(candidate.installIdentity, 64) || !hexDigest(candidate.environmentRevision, 64)) {
      throw new CorpusLaunchError("Corpus namespace identity is invalid");
    }
  }
  if (known.some(candidate => candidate.namespaceId === identity.namespaceId
    && (candidate.installIdentity !== identity.installIdentity || candidate.environmentRevision !== identity.environmentRevision))) {
    throw new CorpusLaunchError("Corpus namespace collision");
  }
}

function hexDigest(value: unknown, width: number): boolean {
  return typeof value === "string" && value.length === width && /^[a-f0-9]+$/u.test(value);
}

function digest(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }

// Explicit null must reach validation instead of selecting a default.
function defaultInput(value: unknown, fallback: unknown): unknown {
  if (value === undefined) return fallback;
  return value;
}

function inputPath(base: string, value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) throw new CorpusLaunchError("Corpus launch path is invalid");
  return resolve(base, value);
}

async function privateDirectoryIfPresent(path: string): Promise<boolean> {
  let metadata;
  try { metadata = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  if (!metadata.isDirectory() || metadata.uid !== process.getuid?.() || (metadata.mode & 0o077) !== 0) {
    throw new CorpusLaunchError("Corpus namespace directory is unsafe");
  }
  await access(path, constants.R_OK | constants.W_OK | constants.X_OK);
  return true;
}

async function accountEnvironment(inputs: CorpusLaunchInputs): Promise<Record<string, string>> {
  if (!isAbsolute(inputs.installationBase) || !Number.isSafeInteger(inputs.uid) || inputs.uid !== process.getuid?.()) {
    throw new CorpusLaunchError("Corpus installation account is invalid");
  }
  if (Object.entries(inputs.environment).some(([key, value]) => key.startsWith("AIDB_") && value !== undefined)) {
    throw new CorpusLaunchError("Unset AIDB_* overrides");
  }
  const suppliedHome = inputs.environment.HOME;
  if (suppliedHome === undefined || !isAbsolute(suppliedHome)) throw new CorpusLaunchError("Corpus HOME is invalid");
  const home = await realpath(inputPath(inputs.installationBase, suppliedHome));
  const metadata = await lstat(home);
  if (!metadata.isDirectory() || metadata.uid !== inputs.uid) throw new CorpusLaunchError("Corpus installation account is invalid");
  preflightCorpusSockets(home);
  const result = Object.assign(Object.create(null) as Record<string, string>, { HOME: home, USERPROFILE: home });
  for (const [key, fallback] of [["XDG_CONFIG_HOME", ".config"], ["XDG_STATE_HOME", ".local/state"],
    ["XDG_DATA_HOME", ".local/share"], ["XDG_CACHE_HOME", ".cache"]]) {
    const explicit = inputs.environment[key!];
    result[key!] = absentPathIdentity(inputPath(inputs.installationBase, defaultInput(explicit, join(home, fallback!))));
  }
  return result;
}

async function hostRoot(inputs: CorpusLaunchInputs): Promise<string | undefined> {
  const canonical = inputs.config.corpus.canonicalNodeId;
  if (canonical === undefined) throw new CorpusLaunchError("Corpus canonical node is missing");
  if (canonical !== inputs.config.daemon.nodeId) return undefined;
  const root = await realpath(inputPath(inputs.installationBase, requireCorpusDataPath(inputs.config, "authoringRoot", resolveConfigFilePath(inputs.environment))));
  if (!(await lstat(root)).isDirectory()) throw new CorpusLaunchError("Corpus authoring root is invalid");
  assertCorpusRootIdentity(root, await realpath(inputs.publisher.canonical.authoringRoot),
    absentPathIdentity(join(inputs.publisher.corpusHome, "snapshots")));
  const corpusRoot = absentPathIdentity(inputPath(inputs.installationBase, inputs.config.paths.corpusRoot));
  const offset = relative(corpusRoot, root);
  if (offset === "" || (!offset.startsWith(`..${sep}`) && offset !== ".." && !isAbsolute(offset))) {
    throw new CorpusLaunchError("Corpus authoring root is inside snapshot storage");
  }
  return root;
}

async function corpusWriteLockPath(home: string): Promise<string> {
  const path = join(home, ".local/state/cairn/corpus-write-lock.db");
  if (absentPathIdentity(dirname(path)) !== dirname(path)) throw new CorpusLaunchError("Corpus write-lock directory is aliased");
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink()) throw new CorpusLaunchError("Corpus write-lock file is unsafe");
    await access(path, constants.R_OK | constants.W_OK);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  let parent = dirname(path);
  for (;;) {
    try { await access(parent, constants.R_OK | constants.W_OK | constants.X_OK); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; parent = dirname(parent); }
  }
  return path;
}

function denseOptions(inputs: CorpusLaunchInputs): Readonly<{ dense: string; timeout: string }> {
  const dense = defaultInput(inputs.disableDense, "0");
  const timeout = defaultInput(inputs.embedInitTimeoutMs, 60_000);
  if ((dense !== "0" && dense !== "1") || typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 300_000) {
    throw new CorpusLaunchError("Corpus embedding options are invalid");
  }
  return { dense, timeout: String(timeout) };
}

function launchDatabasePath(inputs: CorpusLaunchInputs, configPath: string): string {
  if (inputs.dbPath !== undefined) return inputPath(inputs.installationBase, inputs.dbPath);
  return inputPath(inputs.installationBase, requireCorpusDataPath(inputs.config, "databasePath", configPath));
}

/** Claude fills these in from the session's environment at each start, and leaves an unset one empty. */
export const SESSION_ENVIRONMENT = {
  HERDR_PANE_ID: "${HERDR_PANE_ID:-}", CLAUDE_JOB_DIR: "${CLAUDE_JOB_DIR:-}", CAIRN_AGENT_KIND: "${CAIRN_AGENT_KIND:-}",
} as const;

export async function deriveCorpusLaunch(inputs: CorpusLaunchInputs): Promise<OwnedCorpusDefinition> {
  const suppliedNamespaces: unknown = inputs.knownNamespaces;
  if (suppliedNamespaces !== undefined && !Array.isArray(suppliedNamespaces)) throw new CorpusLaunchError("Corpus namespace list is invalid");
  const options = denseOptions(inputs);
  const account = await accountEnvironment(inputs);
  const paths = resolveHostInstallPaths(account, inputs.config.daemon.nodeId);
  const slot = inputPath(inputs.installationBase, inputs.releaseSlot);
  const releaseSlot = join(await realpath(dirname(slot)), basename(slot));
  const command = inputs.config.connector?.corpusMcpHost;
  if (command === undefined) throw new CorpusLaunchError("Corpus Node command is missing");
  const nodePath = inputPath(inputs.installationBase, command.nodePath);
  await requireProgram(nodePath);
  const serverPath = join(releaseSlot, "packages/mcp/dist/server.mjs");
  // A build publishes the entry as a symlink to its stamped bundle; the stable path lets a directory swap reach a running session.
  const distribution = dirname(serverPath);
  const configuredServer = inputPath(inputs.installationBase, command.serverPath);
  // Resolve the parent while keeping the stable entry name across bundle swaps.
  if (join(await realpath(dirname(configuredServer)), basename(configuredServer)) !== serverPath || await realpath(distribution) !== distribution) {
    throw new CorpusLaunchError("Corpus server must use the stable release slot");
  }
  const bundle = await realpath(serverPath);
  if (dirname(bundle) !== distribution || !(await lstat(bundle)).isFile()) throw new CorpusLaunchError("Corpus server must be a bundle in the release slot");
  await access(serverPath, constants.R_OK);
  const muxPath = await verifyPinnedMux({ environment: account, platform: inputs.platform ?? process.platform, architecture: inputs.architecture ?? process.arch });
  const root = await hostRoot(inputs);
  const home = account.HOME!;
  const environment: Record<string, string> = { ...account, PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C",
    __CF_USER_TEXT_ENCODING: `${inputs.uid}:0:0`, ...(root === undefined ? {} : { AIDB_ROOT: root }),
    AIDB_CORPUS_CONFIG: paths.publisherConfigPath,
    CAIRN_DB_PATH: launchDatabasePath(inputs, paths.configPath),
    CAIRN_VEC_DB: join(home, ".cache/cairn/aidb-vec.db"), CAIRN_FASTEMBED_CACHE: join(home, ".cache/cairn/fastembed"),
    CAIRN_DISABLE_DENSE: options.dense, CAIRN_EMBED_INIT_TIMEOUT_MS: options.timeout,
    CAIRN_CORPUS_WRITE_LOCK_DB: await corpusWriteLockPath(home), MCPMUX_DISABLE_LAUNCHER: "1", MCPMUX_ENGINE: "1" };
  const installIdentity = digest({ releaseSlot, configPath: paths.configPath });
  const environmentRevision = digest({ environment, muxPath, nodePath, serverPath, pinDigest: MCP_MUX_ASSETS["darwin/arm64"].sha256 });
  const namespaceId = digest({ installIdentity, environmentRevision }).slice(0, 8);
  const identity = { installIdentity, environmentRevision, namespaceId };
  assertNamespaceAvailable(identity, inputs.knownNamespaces ?? []);
  const namespace = join(home, ".cm", namespaceId);
  await privateDirectoryIfPresent(join(home, ".cm"));
  if (await privateDirectoryIfPresent(namespace)) {
    const entries = await readdir(namespace);
    const known = inputs.knownNamespaces ?? [];
    if (entries.length > 0 && !known.some(candidate => candidate.namespaceId === namespaceId
      && candidate.installIdentity === installIdentity && candidate.environmentRevision === environmentRevision)) {
      throw new CorpusLaunchError("Corpus namespace ownership is missing");
    }
  }
  const { PATH, ...otherEnvironment } = environment;
  // Left out of the revision above: they differ in each session, and one install keeps one namespace.
  const completedEnvironment = { ...account, PATH: PATH!, ...SESSION_ENVIRONMENT, TMPDIR: namespace, TMP: namespace, TEMP: namespace, ...otherEnvironment };
  if ((await (inputs.probeNodeVersion ?? probeNodeVersion)(nodePath, completedEnvironment)).trim() !== process.version) throw new CorpusLaunchError("Corpus Node version differs from the CLI");
  const prefix = ["-i", ...Object.entries(completedEnvironment).map(([key, value]) => `${key}=${value}`), muxPath];
  const registration = { command: "/usr/bin/env", args: [...prefix, "--isolated", nodePath, serverPath], env: {} };
  return { ...identity, version: 1, scope: "user", name: "cairn-corpus", namespace,
    pinDigest: MCP_MUX_ASSETS["darwin/arm64"].sha256, environment: completedEnvironment, prefix, registration,
    launchDigest: digest({ registration, environment: completedEnvironment }) };
}

export function corpusControlInvocation(definition: OwnedCorpusDefinition, args: readonly string[], cwd?: string): CorpusInvocation {
  if (args.length === 0 || args.some(value => value.trim() === "" || value.includes("\0"))
    || (cwd !== undefined && (!isAbsolute(cwd) || cwd.includes("\0")))) throw new CorpusLaunchError("Corpus mux invocation is invalid");
  return { command: "/usr/bin/env", args: [...definition.prefix, ...args], env: {}, ...(cwd === undefined ? {} : { cwd }) };
}
