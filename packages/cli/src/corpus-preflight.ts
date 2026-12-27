import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, join, relative, isAbsolute, sep, win32 } from "node:path";
import { ConfigResolutionError, namesRetiredAgentCredentials, parseExistingConfig, requireCorpusDataPath, RETIRED_AGENT_CREDENTIALS_KEY, resolveConfigFilePath, type CairnConfigInput } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { parseCorpusConfig, type CorpusConfig } from "@cairn/corpus-core/corpus-write-guard";
import { assertCorpusHost, assertCorpusRootIdentity } from "@cairn/corpus-core";
import { parseGithubRepository } from "./backup/git.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { definitionRoot } from "./definition-root.ts";
import { absentPathIdentity, requirePrivateFile, requireProgram } from "./corpus-files.ts";
import type { CorpusInitContext } from "./corpus-context.ts";
export { discoverCorpusProgram } from "./corpus-program.ts";
import { probeNodeVersion } from "./node-version.ts";
import { validateLegacyCorpus, type LegacySetup } from "./corpus-older-install.ts";
import { nativeDirectoryProtection, type DirectoryProtection } from "./corpus-private-directories.ts";
import { readProtectedText } from "./admission-files.ts";

export type CorpusInputs = Readonly<{
  paths: ReturnType<typeof resolveHostInstallPaths>; config: CairnConfigInput;
  configText: string; publisher: CorpusConfig & { remoteUrl: string }; publisherText: string;
  root: string; nodeId: string; sshProgram: string; command: Readonly<{ nodePath: string; serverPath: string }>;
}>;
export type LocalCorpusInputs = Omit<CorpusInputs, "publisher" | "sshProgram"> & { publisher: CorpusConfig };

export function preflightLegacyCorpus(context: Pick<CorpusInitContext, "environment" | "platform"> & { directoryProtection?: Pick<DirectoryProtection, "plan"> }, setup: LegacySetup) {
  return validateLegacyCorpus(context, setup, undefined,
    async root => (await (context.directoryProtection ?? nativeDirectoryProtection).plan(root)).kind === "unchanged",
    path => readProtectedText(path, { platform: context.platform }));
}

export async function preflightCorpusBootstrapInputs(context: CorpusInitContext): Promise<LocalCorpusInputs> {
  refuseCorpusOverrides(context.environment);
  const configPath = resolveConfigFilePath(context.environment);
  await requirePrivateFile(configPath, "CORPUS_CONFIG_UNSAFE", context.platform);
  const configText = await readFile(configPath, "utf8");
  let raw: unknown;
  try { raw = JSON.parse(configText); }
  catch { throw new Error("CORPUS_CONFIG_INVALID: host config is not valid JSON"); }
  if (namesRetiredAgentCredentials(raw)) throw new Error(`config ${configPath} names ${RETIRED_AGENT_CREDENTIALS_KEY}`);
  let parsed;
  try { parsed = parseExistingConfig(configText, configPath); }
  catch (error) {
    if (!(error instanceof ConfigResolutionError)) throw error;
    throw new Error(`CORPUS_CONFIG_INVALID: ${error.issues.map((issue) => issue.path === "<root>" ? "" : issue.path).join(", ")}`, { cause: error });
  }
  const config = raw as CairnConfigInput;
  const nodeId = parsed.daemon.nodeId;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(nodeId)) throw new Error("CORPUS_NODE_INVALID");
  const paths = resolveHostInstallPaths(context.environment, nodeId);
  await requirePrivateFile(paths.publisherConfigPath, "CORPUS_PUBLISHER_CONFIG_UNSAFE", context.platform);
  const publisherText = await readFile(paths.publisherConfigPath, "utf8");
  const publisher = parseCorpusConfig(publisherText);
  if (publisher === null || (publisher.remoteUrl !== undefined && parseGithubRepository(publisher.remoteUrl) === undefined)) throw new Error("CORPUS_PUBLISHER_INVALID");
  if (publisher.remoteUrl !== undefined) throw new Error("CORPUS_REMOTE_INIT_REMOVED: use local host setup");
  assertCorpusHost(publisher);
  const root = absentPathIdentity(requireCorpusDataPath(parsed, "authoringRoot", configPath));
  assertCorpusRootIdentity(root, absentPathIdentity(publisher.canonical.authoringRoot), absentPathIdentity(join(publisher.corpusHome, "snapshots")));
  if (absentPathIdentity(parsed.paths.corpusRoot) !== absentPathIdentity(publisher.corpusHome)) throw new Error("CORPUS_SNAPSHOT_ROOT_MISMATCH");
  if (parsed.corpus?.canonicalNodeId !== undefined && parsed.corpus.canonicalNodeId !== nodeId) throw new Error("CORPUS_OWNERSHIP_CONFLICT");
  const problems: string[] = [];
  const record = await readInstallRecord(paths.recordPath, problems);
  if (problems.length > 0 || record.member !== undefined || parsed.sidecar.fleet?.uplink === undefined) throw new Error("CORPUS_HOST_INSTALL_REQUIRED");
  if (record.admissions?.some((attempt) => attempt.blocking)) throw new Error("CORPUS_HOST_ADMISSION_PENDING: resolve the host install admission before bootstrap");
  const command = parsed.connector?.corpusMcpHost;
  if (command === undefined) throw new Error("CORPUS_MCP_COMMAND_MISSING: rerun host install");
  await requireProgram(command.nodePath);
  try {
    const version = await (context.probeNodeVersion ?? probeNodeVersion)(command.nodePath, context.environment);
    if (version.trim() !== process.version) throw new Error("Node versions differ");
  } catch { throw new Error("CORPUS_NODE_PROGRAM_INVALID: installed Node must run and match the CLI runtime; rerun host install under the repository's pinned Node"); }
  await requireReadableBundle(command.serverPath, context);
  return { paths, config, configText, publisher, publisherText, root, nodeId, command };
}

export function refuseCorpusOverrides(environment: NodeJS.ProcessEnv): void {
  if (Object.keys(environment).some((key) => key.startsWith("AIDB_") && environment[key] !== undefined)) throw new Error("CORPUS_OVERRIDES_REFUSED: unset AIDB_*; supervised readers do not receive them");
}

/**
 * In link mode the field names `releases\current`, which setup checks before the services stage flips it; it must match
 * the link path as text, and the bundle is read from this real release, never by resolving the link.
 */
function bundleInRelease(path: string, context: Pick<CorpusInitContext, "platform" | "repositoryRoot" | "environment">): string {
  const link = definitionRoot(context).link;
  if (link === undefined) return path;
  const entry = ["packages", "mcp", "dist", "server.mjs"] as const;
  if (win32.resolve(path).toLowerCase() !== win32.join(link.current, ...entry).toLowerCase()) throw new Error("CORPUS_MCP_BUNDLE_INVALID");
  return win32.join(link.release, ...entry);
}

async function requireReadableBundle(configured: string, context: Pick<CorpusInitContext, "platform" | "repositoryRoot" | "environment">): Promise<void> {
  const repository = context.repositoryRoot;
  try {
    if (!isAbsolute(configured)) throw new Error("CORPUS_MCP_BUNDLE_INVALID");
    const path = bundleInRelease(configured, context);
    const expected = await realpath(join(await realpath(repository), "packages", "mcp", "dist", "server.mjs"));
    const target = await realpath(path);
    const within = relative(await realpath(repository), target);
    if (target !== expected || within === ".." || within.startsWith(`..${sep}`) || !(await lstat(target)).isFile()) throw new Error("CORPUS_MCP_BUNDLE_INVALID");
    await readFile(target);
    absentPathIdentity(dirname(path));
  } catch { throw new Error("CORPUS_MCP_BUNDLE_INVALID"); }
}
