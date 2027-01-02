/*
 * @cairn/mcp: read-only AIDB corpus reader (Node, C27.2).
 *
 * The Node counterpart to the app's `aidb-index.ts`, which is Tauri-FS-bound and
 * cannot be imported here (C27 design §4 / §8.1 module-boundary finding). This
 * walks the AIDB root with `node:fs`, parses each markdown file through the
 * shared `@cairn/core` primitives, and produces the same `ParsedDoc` shape so
 * the wikilink resolver / backlink index reuse drops in unchanged.
 *
 * Parity with the app index, on purpose:
 *   - SKIP_DIRS mirrors aidb-index.ts (`.obsidian/.git/.trash/node_modules` +
 *     `_inbox`). `_topics/` is skipped from the DOC scan and parsed separately
 *     (topic manifests are a different shape; they feed the graph, not search).
 *   - symlinked directories and files are NOT followed: a symlink out of the
 *     tree must not smuggle foreign files into the corpus (read-side analogue of
 *     the write path's no-symlink-ancestor rule).
 *   - `bodies` is keyed by absolute path (`${root}/${relPath}`), the established
 *     aidb-index contract `buildBacklinkIndex` expects.
 *
 * A metadata check bounds external-edit staleness without discarding unchanged
 * parsed documents.
 */
import {lstat, readdir, readFile, realpath, stat} from "node:fs/promises";
import nodePath from "node:path";
import {basename, join} from "node:path";
import {
	detectDocSuffix,
	extractH1,
	extractJiraKeys,
	isValidSlug,
	parseTopic,
	type ParsedDoc,
	type ParsedTopic,
} from "@cairn/core";
import {resolveAidbRoot} from "./aidb-root.ts";
import {type CorpusSnapshotFreshness} from "./corpus-freshness.ts";
import {CorpusCache} from "./corpus-cache.ts";
import {ReadError} from "./errors.ts";
import {assertHtmlTextSafe} from "./html-document.ts";
import {readHtmlFile, type HtmlRootIdentity} from "./html-file.ts";
import {isCorpusHtmlPath, isHtmlPath} from "./read-path.ts";
import {isKnowledgePath} from "./inbox/knowledge-path.ts";


// Mirrors aidb-index.ts SKIP_DIRS. `_topics` is handled separately (parsed as
// topic manifests), so it is also skipped by the doc walk.
const DOC_SKIP_DIRS = new Set([".obsidian", ".git", ".trash", "node_modules", "_inbox", "_topics"]);
const TOPICS_DIR = "_topics";

export function isCorpusIgnoredDirectory(name: string): boolean {
	const folded = name.normalize("NFC").toLowerCase().replace(/[ .]+$/u, "");
	return name.startsWith(".") || DOC_SKIP_DIRS.has(folded);
}

export interface Corpus {
	root: string;
	docs: ParsedDoc[];
	/** Absolute-path-keyed bodies (`${root}/${relPath}`): backlink-index contract. */
	bodies: Map<string, string>;
	topics: ParsedTopic[];
	/** Keep raw manifests out of document search and backlink inputs. */
	topicManifests?: ReadonlyMap<string, {topic: ParsedTopic; content: string}>;
	coverageFailures: CorpusCoverageFailure[];
	freshness?: CorpusSnapshotFreshness;
}

type CorpusCoverageOperation = "readdir" | "readFile" | "stat" | "parse";

export interface CorpusCoverageFailure {
	path: string;
	operation: CorpusCoverageOperation;
	reason: string;
}

export function isTopicCoverageFailure(failure: CorpusCoverageFailure, root: string): boolean {
	const topicsRoot = join(root, TOPICS_DIR);
	return isPathWithin(topicsRoot, failure.path);
}

export function isTopicCoverageFailureForSlug(failure: CorpusCoverageFailure, root: string, slug: string): boolean {
	const topicsRoot = join(root, TOPICS_DIR);
	if (failure.path === root && failure.operation === "readdir") return true;
	if (failure.path === topicsRoot && failure.operation === "readdir") return true;
	if (failure.path === topicsRoot || !isPathWithin(topicsRoot, failure.path)) return false;
	if (failure.operation === "readdir") return true;
	if (failure.operation !== "readFile" && failure.operation !== "stat" && failure.operation !== "parse") return true;
	return basename(failure.path).replace(/\.md$/i, "") === slug;
}

export function isCorpusLoadFailure(failure: CorpusCoverageFailure, root: string): boolean {
	return failure.path === root && failure.operation === "readdir";
}

export interface CorpusOptions {
	aidbRoot?: string;
	rootIdentity?: HtmlRootIdentity;
	/** Compare the files now instead of waiting out the check interval. */
	forceFresh?: boolean;
	/** Injected clock (tests). */
	now?: () => number;
}

interface DirEnt {
	name: string;
	isDirectory(): boolean;
	isFile(): boolean;
	isSymbolicLink(): boolean;
}

interface FileIdentity {
	dev: bigint;
	ino: bigint;
}

type TopicsDirectoryStatus = "present" | "missing" | "unavailable";

function hasErrorCode(error: unknown, code: string): boolean {
	if (typeof error !== "object" || error === null || !("code" in error)) return false;
	return error.code === code;
}

function formatCoverageReason(error: unknown, root: string): string {
	if (typeof error === "object" && error !== null) {
		const errorRecord = error as Record<string, unknown>;
		const code = typeof errorRecord.code === "string" ? errorRecord.code : undefined;
		if (code !== undefined) {
			const syscall = typeof errorRecord.syscall === "string" ? errorRecord.syscall : undefined;
			return syscall === undefined ? code : `${code}: ${syscall}`;
		}
	}
	const message = error instanceof Error ? error.message : String(error);
	return root.length === 0 ? message : message.split(root).join("<corpus>");
}

type PathModule = Pick<typeof nodePath, "isAbsolute" | "relative" | "sep">;

function isPathWithin(rootPath: string, candidatePath: string, pathModule: PathModule = nodePath): boolean {
	const relativePath = pathModule.relative(rootPath, candidatePath);
	return (
		relativePath === "" ||
		(relativePath !== ".." &&
			!relativePath.startsWith(`..${pathModule.sep}`) &&
			!pathModule.isAbsolute(relativePath))
	);
}

function relativize(absPath: string, root: string, pathModule: PathModule = nodePath): string {
	if (!isPathWithin(root, absPath, pathModule)) return absPath;
	// Document IDs cross machines, so the separator cannot depend on the host OS.
	return pathModule.relative(root, absPath).split(pathModule.sep).join("/");
}

function recordRootFailure(root: string, coverageFailures: CorpusCoverageFailure[], reason: string): void {
	coverageFailures.push({path: root, operation: "readdir", reason});
	process.stderr.write(`[cairn-mcp] corpus: readdir failed ${root}: ${reason}\n`);
}

function hasSameFileIdentity(expectedIdentity: FileIdentity, actualIdentity: FileIdentity): boolean {
	return expectedIdentity.dev === actualIdentity.dev && expectedIdentity.ino === actualIdentity.ino;
}

async function readRootIdentity(root: string, coverageFailures: CorpusCoverageFailure[]): Promise<FileIdentity | null> {
	try {
		const rootInfo = await stat(root, {bigint: true});
		if (!rootInfo.isDirectory()) {
			recordRootFailure(root, coverageFailures, "not a directory");
			return null;
		}
		return {dev: rootInfo.dev, ino: rootInfo.ino};
	} catch (error) {
		recordRootFailure(root, coverageFailures, formatCoverageReason(error, root));
		return null;
	}
}

async function confirmRootIdentity(
	root: string,
	expectedIdentity: FileIdentity,
	coverageFailures: CorpusCoverageFailure[],
): Promise<boolean> {
	try {
		const currentRootInfo = await stat(root, {bigint: true});
		if (!currentRootInfo.isDirectory()) {
			recordRootFailure(root, coverageFailures, "not a directory");
			return false;
		}
		const currentRootIdentity = {dev: currentRootInfo.dev, ino: currentRootInfo.ino};
		if (!hasSameFileIdentity(expectedIdentity, currentRootIdentity)) {
			recordRootFailure(root, coverageFailures, "corpus root changed during topic scan");
			return false;
		}
		return true;
	} catch (error) {
		recordRootFailure(root, coverageFailures, formatCoverageReason(error, root));
		return false;
	}
}

async function canReadTopicsDirectory(
	root: string,
	topicsDir: string,
	rootIdentity: FileIdentity,
	coverageFailures: CorpusCoverageFailure[],
): Promise<TopicsDirectoryStatus> {
	try {
		const topicsInfo = await lstat(topicsDir);
		if (topicsInfo.isSymbolicLink()) {
			const reason = "refusing to follow symlink";
			coverageFailures.push({path: topicsDir, operation: "readdir", reason});
			process.stderr.write(`[cairn-mcp] corpus: readdir failed ${topicsDir}: ${reason}\n`);
			return "unavailable";
		}
		return "present";
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) {
			return (await confirmRootIdentity(root, rootIdentity, coverageFailures)) ? "missing" : "unavailable";
		}
		const reason = formatCoverageReason(error, root);
		coverageFailures.push({path: topicsDir, operation: "readdir", reason});
		process.stderr.write(`[cairn-mcp] corpus: readdir failed ${topicsDir}: ${reason}\n`);
		return "unavailable";
	}
}

/** Unreadable directories are recorded and skipped so one bad directory does not abort the walk. */
async function walkDocuments(
	dir: string,
	skipDirs: Set<string>,
	coverageFailures: CorpusCoverageFailure[],
	root: string,
	includeHtml = false,
): Promise<string[]> {
	const out: string[] = [];
	let entries: DirEnt[];
	try {
		entries = (await readdir(dir, {withFileTypes: true}))
			.filter((entry) => dir !== root || !isKnowledgePath(entry.name));
	} catch (error) {
		const reason = formatCoverageReason(error, root);
		coverageFailures.push({path: dir, operation: "readdir", reason});
		process.stderr.write(`[cairn-mcp] corpus: readdir failed ${dir}: ${reason}\n`);
		return out;
	}
	const topicsRoot = join(root, TOPICS_DIR);
	const isInsideTopics = isPathWithin(topicsRoot, dir);
	for (const ent of entries) {
		if (ent.isSymbolicLink()) {
			if (isInsideTopics) {
				const symlinkPath = join(dir, ent.name);
				const operation: CorpusCoverageOperation = ent.name.toLowerCase().endsWith(".md") ? "readFile" : "readdir";
				const reason = "refusing to follow symlink";
				coverageFailures.push({path: symlinkPath, operation, reason});
				process.stderr.write(`[cairn-mcp] corpus: ${operation} failed ${symlinkPath}: ${reason}\n`);
			}
			continue; // never follow symlinks out of the tree
		}
		if (ent.isDirectory()) {
			if (skipDirs.has(ent.name) || ent.name.startsWith(".")) continue;
			out.push(...(await walkDocuments(join(dir, ent.name), skipDirs, coverageFailures, root, includeHtml)));
		} else if (ent.isFile() && (ent.name.toLowerCase().endsWith(".md")
			|| (includeHtml && isCorpusHtmlPath(relativize(join(dir, ent.name), root))))) {
			out.push(join(dir, ent.name));
		}
	}
	return out;
}

async function parseDoc(
	absPath: string,
	root: string,
	coverageFailures: CorpusCoverageFailure[],
): Promise<{doc: ParsedDoc; body: string} | null> {
	let content: string;
	try {
		content = await readFile(absPath, "utf8");
	} catch (error) {
		const reason = formatCoverageReason(error, root);
		coverageFailures.push({path: absPath, operation: "readFile", reason});
		process.stderr.write(`[cairn-mcp] corpus: read failed ${absPath}: ${reason}\n`);
		return null;
	}
	let mtimeMs: number;
	try {
		const info = await stat(absPath);
		mtimeMs = info.mtimeMs;
	} catch (error) {
		const reason = formatCoverageReason(error, root);
		coverageFailures.push({path: absPath, operation: "stat", reason});
		process.stderr.write(`[cairn-mcp] corpus: read failed ${absPath}: ${reason}\n`);
		return null;
	}
	const documentBasename = basename(absPath);
	const relPath = relativize(absPath, root);
	return {
		doc: {
			path: relPath,
			basename: documentBasename,
			h1: extractH1(content),
			suffix: detectDocSuffix(relPath),
			jiraKeys: extractJiraKeys(content),
			mtimeMs,
		},
		body: content,
	};
}

async function readTopics(
	root: string,
	coverageFailures: CorpusCoverageFailure[],
	topicManifests?: Map<string, {topic: ParsedTopic; content: string}>,
): Promise<ParsedTopic[]> {
	const topicsDir = join(root, TOPICS_DIR);
	if (coverageFailures.some((failure) => isCorpusLoadFailure(failure, root))) return [];
	const rootIdentity = await readRootIdentity(root, coverageFailures);
	if (rootIdentity === null) return [];
	const topicsDirectoryStatus = await canReadTopicsDirectory(root, topicsDir, rootIdentity, coverageFailures);
	if (topicsDirectoryStatus !== "present") return [];
	// Topic manifests are flat `.md` files in `_topics/`. The walk rejects
	// symlink entries while walking, and the directory is optional.
	const absPaths = await walkDocuments(topicsDir, new Set(), coverageFailures, root);
	const topics: ParsedTopic[] = [];
	for (const abs of absPaths) {
		const topicBasename = basename(abs);
		const slug = topicBasename.replace(/\.md$/i, "");
		if (!isValidSlug(slug)) continue;
		let content: string;
		try {
			content = await readFile(abs, "utf8");
		} catch (error) {
			const reason = formatCoverageReason(error, root);
			coverageFailures.push({path: abs, operation: "readFile", reason});
			process.stderr.write(`[cairn-mcp] corpus: topic read failed ${abs}: ${reason}\n`);
			continue;
		}
		let mtimeMs: number;
		try {
			const info = await stat(abs);
			mtimeMs = info.mtimeMs;
		} catch (error) {
			const reason = formatCoverageReason(error, root);
			coverageFailures.push({path: abs, operation: "stat", reason});
			process.stderr.write(`[cairn-mcp] corpus: topic read failed ${abs}: ${reason}\n`);
			continue;
		}
		const parsed = parseTopicManifest(abs, content, mtimeMs, coverageFailures, root);
		if (parsed) {
			topics.push(parsed);
			topicManifests?.set(abs, {topic: parsed, content});
		}
	}
	return topics;
}

function parseTopicManifest(
	absPath: string,
	content: string,
	mtimeMs: number,
	coverageFailures: CorpusCoverageFailure[],
	root: string,
): ParsedTopic | null {
	try {
		const parsed = parseTopic(relativize(absPath, root), content, mtimeMs);
		if (parsed) return parsed;
		const reason = "topic manifest has no frontmatter";
		coverageFailures.push({path: absPath, operation: "parse", reason});
		process.stderr.write(`[cairn-mcp] corpus: topic parse failed ${absPath}: ${reason}\n`);
	} catch (error) {
		const reason = formatCoverageReason(error, root);
		coverageFailures.push({path: absPath, operation: "parse", reason});
		process.stderr.write(`[cairn-mcp] corpus: topic parse failed ${absPath}: ${reason}\n`);
	}
	return null;
}

type Documents = Pick<Corpus, "docs" | "bodies">;
type ParsedCorpus = Omit<Corpus, "freshness"> & {searchable: Documents; markdownFailures: CorpusCoverageFailure[]};

async function indexedHtml(root: string, path: string, failures: CorpusCoverageFailure[], identity?: HtmlRootIdentity): Promise<{doc: ParsedDoc; body: string} | null> {
	try {
		assertHtmlTextSafe(path);
		const {html, mtimeMs} = await readHtmlFile(root, path, {exactCase: false, identity});
		return {doc: {
			path, mtimeMs, suffix: html.kind, h1: html.title, basename: basename(path),
			jiraKeys: extractJiraKeys(html.visibleText),
		}, body: html.visibleText};
	} catch (error) {
		if (!(error instanceof ReadError)) throw error;
		// An I/O failure is incomplete search coverage. Invalid documents are outside that coverage.
		if (error.code === "IO_ERROR" || error.code === "ESCAPES_ROOT") {
			failures.push({path: join(root, path), operation: "readFile", reason: error.message});
		}
		return null;
	}
}

async function build(root: string, identity?: HtmlRootIdentity): Promise<ParsedCorpus> {
	const coverageFailures: CorpusCoverageFailure[] = [];
	const absPaths = await walkDocuments(root, DOC_SKIP_DIRS, coverageFailures, root, true);
	const docs: ParsedDoc[] = [];
	const bodies = new Map<string, string>();
	const htmlDocuments: {doc: ParsedDoc; body: string}[] = [];
	const htmlFailures: CorpusCoverageFailure[] = [];
	for (const abs of absPaths) {
		if (isHtmlPath(abs)) {
			const parsed = await indexedHtml(root, relativize(abs, root), htmlFailures, identity);
			if (parsed) htmlDocuments.push(parsed);
			continue;
		}
		const parsed = await parseDoc(abs, root, coverageFailures);
		if (!parsed) continue;
		docs.push(parsed.doc);
		bodies.set(`${root}/${parsed.doc.path}`, parsed.body);
	}
	const topicManifests = new Map<string, {topic: ParsedTopic; content: string}>();
	const topics = await readTopics(root, coverageFailures, topicManifests);
	const searchable = htmlDocuments.length === 0 ? {docs, bodies} : {
		docs: [...docs, ...htmlDocuments.map(({doc}) => doc)],
		bodies: new Map([...bodies, ...htmlDocuments.map(({doc, body}) => [`${root}/${doc.path}`, body] as const)]),
	};
	return {root, docs, bodies, topics, topicManifests, searchable,
		coverageFailures: [...coverageFailures, ...htmlFailures], markdownFailures: coverageFailures};
}

let cache: CorpusCache<ParsedCorpus> | null = null;
export async function loadCorpus(opts: CorpusOptions = {}, includeHtml = false): Promise<Corpus> {
	const root = (opts.aidbRoot ? opts.aidbRoot : resolveAidbRoot()).replace(/\/+$/, "");
	const now = opts.now ? opts.now() : Date.now();
	const identity = opts.rootIdentity;
	const key = identity === undefined ? undefined : `${identity.dev}:${identity.ino}`;
	// A caller without the identity (a write's topic warning) reuses the reads' copy of the same folder.
	const named = identity === undefined && cache !== null && cache.root !== root
		? await realpath(root).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; return root; })
		: root;
	if (cache === null || (identity !== undefined ? cache.root !== root || cache.rootKey !== key : cache.root !== named)) {
		cache = new CorpusCache(root, () => build(root, identity), key);
	}
	const {searchable, markdownFailures, ...corpus} = await cache.read(now, opts.forceFresh === true);
	return {
		...corpus,
		...(includeHtml ? searchable : {coverageFailures: markdownFailures}),
		freshness: {snapshot: null, snapshotFreshness: {state: "unknown", reason: "authoring tree, not a snapshot"}},
	};
}

/** Settles when the comparison of the corpus files now under way ends, with any rebuild it needs. */
export async function corpusComparisons(): Promise<void> {
	await cache?.settled();
}

/** Drop the cache for tests that mutate the fixture corpus between calls. */
export function clearCorpusCache(): void {
	cache = null;
}

/** Live writers invalidate immediately, including when the next read is inside the check interval. */
export function invalidateCorpusCache(): void {
	cache?.invalidate();
}

/**
 * CAI-294: parse `_topics/` only, with no full corpus walk. Filtered to canonical
 * slugs (`isValidSlug`): a hand-created manifest with a non-kebab filename stem
 * is skipped because its slug cannot be assigned over MCP. Return coverage failures
 * so callers can distinguish an empty scan from an incomplete one.
 */
export async function loadTopics(aidbRoot?: string): Promise<Pick<Corpus, "root" | "topics" | "coverageFailures">> {
	const root = (aidbRoot ?? resolveAidbRoot()).replace(/\/+$/, "");
	const coverageFailures: CorpusCoverageFailure[] = [];
	const topics = await readTopics(root, coverageFailures);
	return {root, topics: topics.filter((topic) => isValidSlug(topic.slug)), coverageFailures};
}
