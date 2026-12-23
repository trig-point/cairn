import { accessSync, appendFileSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { ToolSchema } from "./core/tool-schema.ts";
import { createToolRuntime } from "./core/tool-runtime.ts";
import { connectCorpus } from "./seat-corpus.ts";
import { FILE_READ_CAP, GREP_OUTPUT_CAP, readPage, readRegularFile, runRepoTool, safeResolve, within } from "./seat-repo-tools.ts";
import { reviewDigest, type PatchChunk } from "./seat-snapshot.ts";
import { createSemanticSearch, isNodeScript, semanticSnapshotAvailable, type ReviewSeatSemanticSearch } from "./seat-semantic.ts";

export interface ReviewSeatTools {
  /** `root` is the canonical host's authoring folder; a member omits it and its server reads through the relay. */
  readonly corpus?: { readonly server: string; readonly root?: string; readonly configHome?: string };
  readonly semanticSearch?: ReviewSeatSemanticSearch;
}

export type UnavailableSeatTool = "corpus" | "semantic_search";

function tool(name: string, description: string, required: string[], optional: string[] = []): ToolSchema {
  return { type: "function", function: { name, description, parameters: {
    type: "object",
    properties: Object.fromEntries([...required, ...optional].map((key) => [key, { type: "string" }])),
    required,
    additionalProperties: false,
  } } };
}

export const repositoryTools = [
  tool("read_file", "Read a repository-relative file.", ["path"]),
  tool("list_dir", "List a repository-relative directory. Use . for the root.", ["path"]),
  tool("grep", "Find regex matches as file:line:text. Scope with a repository-relative path.", ["pattern"], ["path"]),
];
const PAGED_READ: ToolSchema = { type: "function", function: {
  name: "read_file", description: "Read a repository-relative file one page at a time, from start_line.",
  parameters: { type: "object", properties: { path: { type: "string" }, start_line: { type: "integer", minimum: 1, default: 1 } },
    required: ["path"], additionalProperties: false },
} };
const SEMANTIC = tool("semantic_search", "Find code by meaning. Scope with a repository-relative file or directory.", ["query"], ["path"]);
const CHUNK = tool("read_patch_chunk", "Read a numbered patch chunk by the path in the prompt.", ["path"]);
export const patchChunkTool = CHUNK.function.name;

export type PatchDelivery = Readonly<{ digest: string; path: string; chunks: readonly string[] }>;

export const REVIEW_SEAT_SLOT = "m1-review-seat";
export const VIEW_GROUP_DIRECTORY = "view-groups";
export const REVIEW_SEAT_WORKSPACE_PREFIX = `${REVIEW_SEAT_SLOT}-`;

export function isReviewSeatWorkspaceName(name: string): boolean {
  return name.startsWith(REVIEW_SEAT_WORKSPACE_PREFIX) &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(name.slice(REVIEW_SEAT_WORKSPACE_PREFIX.length));
}

export function patchReceipt(delivery: PatchDelivery, chunk: PatchChunk) {
  return JSON.stringify({ patch: delivery.digest, count: delivery.chunks.length, path: chunk.path,
    bytes: Buffer.byteLength(chunk.text), sha256: reviewDigest(chunk.text) });
}

export function verifyPatchDelivery(delivery: PatchDelivery, chunks: readonly PatchChunk[], received: ReadonlySet<string>): boolean {
  try {
    const expected = chunks.map(chunk => patchReceipt(delivery, chunk));
    const actual = new Set(readFileSync(delivery.path, "utf8").trimEnd().split("\n"));
    return expected.length > 0 && actual.size === expected.length && expected.every(row => actual.has(row) && received.has(row));
  } catch { return false; }
}

function patchReader(delivery: PatchDelivery | undefined) {
  const sent = new Set<string>();
  return (root: string, path: unknown): string => {
    if (!delivery || typeof path !== "string" || !delivery.chunks.includes(path)) return "ERROR: invalid patch chunk";
    try {
      const { body, size } = readRegularFile(safeResolve(root, path));
      if (Buffer.byteLength(body) !== size) return "ERROR: incomplete patch chunk";
      if (!sent.has(path)) {
        appendFileSync(delivery.path, patchReceipt(delivery, { path, text: body }) + "\n", { mode: 0o600 });
        sent.add(path);
      }
      return body;
    } catch { return "ERROR: patch chunk unavailable"; }
  };
}
const CORPUS = [
  tool("cairn_search", "Search Cairn documents and return matching corpus-relative paths.", ["query"], ["path_prefix", "kind"]),
  tool("cairn_get", "Read a Cairn document by corpus-relative path.", ["path"]),
];

export function externalToolPath(repo: string, path: string, label: string): string {
  if (typeof path !== "string" || path.includes("\0") || !isAbsolute(path)) throw new Error(`Expected an absolute ${label} path`);
  const unqualified = resolve(path);
  if (within(repo, unqualified) || within(unqualified, repo)) throw new Error(`${label} overlaps the review checkout`);
  let canonical: string;
  try { canonical = canonicalPath(unqualified); } catch (cause) {
    throw new Error(`Could not resolve ${label}`, { cause });
  }
  if (within(repo, canonical) || within(canonical, repo)) throw new Error(`${label} overlaps the review checkout`);
  return canonical;
}

function canonicalPath(path: string): string {
  try { return realpathSync.native(path); } catch (error: unknown) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) throw error;
    return join(canonicalPath(parent), basename(path));
  }
}

function optionalToolPath(repo: string, path: string, label: string): string | undefined {
  try { return externalToolPath(repo, path, label); } catch (error: unknown) {
    const cause = error instanceof Error ? error.cause as NodeJS.ErrnoException | undefined : undefined;
    if (cause?.code && ["EACCES", "EPERM", "ELOOP", "ENOTDIR"].includes(cause.code)) return undefined;
    throw error;
  }
}

function accessible(path: string, directory = false, executable = false): boolean {
  try {
    if (directory ? !statSync(path).isDirectory() : !statSync(path).isFile()) return false;
    accessSync(path, executable ? constants.X_OK : constants.R_OK);
    return true;
  } catch { return false; }
}

function discoverSemanticSearch(repo: string, settings: ReviewSeatSemanticSearch): ReviewSeatSemanticSearch | undefined {
  const command = optionalToolPath(repo, settings.command, "Chunkhound command");
  const config = optionalToolPath(repo, settings.config, "Chunkhound config");
  const index = optionalToolPath(repo, settings.index, "Semantic index");
  const caBundle = settings.caBundle === undefined ? undefined : optionalToolPath(repo, settings.caBundle, "Semantic CA bundle");
  if (!command || !config || !index ||
      !accessible(command, false, !isNodeScript(command)) || !accessible(config) ||
      !semanticSnapshotAvailable(settings.index) || !semanticSnapshotAvailable(index) ||
      (settings.caBundle !== undefined && (!caBundle || !accessible(caBundle))) ||
      (process.platform === "win32" && /\.(?:cmd|bat|ps1)$/iu.test(command))) return undefined;
  if (isNodeScript(command)) externalToolPath(repo, process.execPath, "Node runtime");
  return { command, config, index, ...(caBundle === undefined ? {} : { caBundle }) };
}

function ambientDirectory(repo: string, directory: string | undefined): string | undefined {
  if (!directory || !isAbsolute(directory) || within(repo, directory)) return undefined;
  try {
    const canonical = canonicalPath(directory);
    return within(repo, canonical) ? undefined : canonical;
  } catch { return undefined; }
}

export function trustedSeatPath(repo: string, path: string | undefined, excluded: readonly string[] = []): string[] {
  return path?.split(delimiter).flatMap((directory) => {
    const trusted = ambientDirectory(repo, directory);
    return trusted === undefined || excluded.some(root => !ambientDirectory(root, directory) || !ambientDirectory(root, trusted)) ? [] : [trusted];
  }) ?? [];
}

/** A member names no root; a host's root must resolve to a readable folder. */
function corpusRootUsable(configured: string | undefined, resolved: string | undefined): boolean {
  return configured === undefined || (resolved !== undefined && accessible(resolved, true));
}

function corpusEnvironment<Env extends object>(env: Env, root: string | undefined, configHome: string | undefined) {
  return { ...env, ...(root === undefined ? {} : { AIDB_ROOT: root }), XDG_CONFIG_HOME: configHome };
}

export function discoverSeatTools(repo: string, config: ReviewSeatTools | undefined) {
  const { PATH, HOME, USERPROFILE, SystemRoot, SYSTEMROOT, XDG_CONFIG_HOME } = process.env;
  const env = { PATH: trustedSeatPath(repo, PATH).join(delimiter), HOME: ambientDirectory(repo, HOME),
    USERPROFILE: ambientDirectory(repo, USERPROFILE), SystemRoot, SYSTEMROOT };
  const corpus = config?.corpus;
  const corpusServer = corpus && optionalToolPath(repo, corpus.server, "Corpus server");
  const corpusRoot = corpus?.root && optionalToolPath(repo, corpus.root, "Corpus root");
  const configHome = corpus?.configHome === undefined
    ? corpus && ambientDirectory(repo, XDG_CONFIG_HOME)
    : optionalToolPath(repo, corpus.configHome, "Corpus config directory");
  const hasCorpusConfig = corpus?.configHome === undefined || (configHome !== undefined && accessible(configHome, true));
  if (corpus) externalToolPath(repo, process.execPath, "Node runtime");
  const semanticConfigured = config?.semanticSearch !== undefined;
  const semantic = config?.semanticSearch && discoverSemanticSearch(repo, config.semanticSearch);
  const available = {
    env,
    corpus: corpusServer && corpusRootUsable(corpus.root, corpusRoot) && hasCorpusConfig && accessible(corpusServer)
      ? { server: corpusServer, env: corpusEnvironment(env, corpusRoot, configHome) } : undefined,
  };
  const unavailableTools: UnavailableSeatTool[] = [];
  if (corpus && !available.corpus) unavailableTools.push("corpus");
  if (semanticConfigured && !semantic) unavailableTools.push("semantic_search");
  return { ...available, semanticConfigured, semantic, unavailableTools };
}

export type SeatToolDiscovery = ReturnType<typeof discoverSeatTools> & {
  readonly patchDelivery?: PatchDelivery;
  /** Set for local Codex and Claude review seats only. */
  readonly pagedReads?: true;
};

/** The one tool list API seats and CLI seats both offer; every entry reads and none writes. */
export function seatToolList(discovery: SeatToolDiscovery, evalMode: boolean): ToolSchema[] {
  return [
    ...repositoryTools.map(schema => discovery.pagedReads && schema.function.name === "read_file" ? PAGED_READ : schema),
    ...(discovery.patchDelivery ? [CHUNK] : []), ...(discovery.semanticConfigured ? [SEMANTIC] : []),
    ...(discovery.corpus && !evalMode ? CORPUS : []),
  ];
}

/** Catalogue tools this seat is not offered, so its prompt can say so instead of leaving it to guess. */
export function unofferedSeatTools(discovery: SeatToolDiscovery): string[] {
  const offered = new Set(seatToolList(discovery, false).map(({ function: tool }) => tool.name));
  return [SEMANTIC, ...CORPUS].map(({ function: tool }) => tool.name).filter(name => !offered.has(name));
}

export function seatToolDependencies(discovery: SeatToolDiscovery, cwd: string, signal: AbortSignal, scratchRoot = cwd,
  inSeatSession = false) {
  const home = { HOME: discovery.env.HOME ?? cwd, USERPROFILE: discovery.env.USERPROFILE ?? cwd };
  const semantic = createSemanticSearch(discovery.semantic, scratchRoot, discovery.env, signal, inSeatSession);
  const readChunk = patchReader(discovery.patchDelivery);
  return {
    closeSemantic: semantic.close,
    buildTools: (_repo: string, evalMode: boolean) => seatToolList(discovery, evalMode),
    buildToolRuntime: (repo: string, evalMode: boolean) => createToolRuntime(repo, {
      createCairn() {
        if (!discovery.corpus) throw new Error("Corpus server unavailable");
        return connectCorpus(discovery.corpus.server, { cwd, env: { ...discovery.corpus.env, ...home }, signal, inSeatSession });
      },
      runRepoTool: (root, name, args) => {
        if (name === CHUNK.function.name) return readChunk(root, args.path);
        if (name === "read_file" && discovery.pagedReads) return readPage(root, args, signal);
        return name === "semantic_search" ? semantic.run(root, args) : runRepoTool(root, name, args, signal);
      },
      grepOutputCap: GREP_OUTPUT_CAP,
      fileReadCap: FILE_READ_CAP,
    }, evalMode),
  };
}
