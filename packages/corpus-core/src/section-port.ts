import {createHash} from "node:crypto";
import {constants, type BigIntStats} from "node:fs";
import {lstat, open, readdir, realpath} from "node:fs/promises";
import {join, relative, sep} from "node:path";
import {detectDocSuffix, extractH1, isValidSlug, parseTopic} from "@cairn/core";
import {TOPICS_DIR, type Corpus, type CorpusOptions} from "./corpus.ts";
import {ReadError} from "./errors.ts";
import type {SearchEmbedding} from "./hybrid.ts";
import {searchSectionCorpus, type SearchHit} from "./read.ts";
import {redactPinnedSecrets} from "./redact.ts";
import {
	computeScopeFingerprint, normalizeSectionScope, normalizeTopicSectionScope, safeMarkdownPath, sectionAllowsFile, sectionMayContainDocs,
	type CorpusSectionDefinition,
} from "./section-scope.ts";
const MAX_QUERY_LENGTH = 512;
export type CorpusSectionSearchRequest = Readonly<{query: string; limit?: number}>;
export type CorpusSectionSearchHit = SearchHit & {score: number};
export type CorpusSectionSearchResult = {hits: CorpusSectionSearchHit[]; searchMode: "hybrid" | "keyword-only"};
export type CorpusSectionDocument = CorpusSectionListEntry & {content: string; redactions: number; sha256?: string};
export type CorpusSectionListEntry = Pick<Corpus["docs"][number], "path" | "h1" | "suffix" | "mtimeMs">;
export interface CorpusSectionPort {
	search(request: CorpusSectionSearchRequest): Promise<CorpusSectionSearchResult>;
	get(path: string): Promise<CorpusSectionDocument>;
	list(): Promise<CorpusSectionListEntry[]>;
}
export type FileCorpusSectionOptions = {
	readonly canonicalNodeId: string;
	readonly protectedPrefixes?: readonly string[];
	readonly corpus: CorpusOptions & {aidbRoot: string};
	readonly embedding?: SearchEmbedding;
} & ({readonly definition?: CorpusSectionDefinition; readonly kind?: never}
	| {readonly kind: "topics"; readonly topicSlugs: readonly string[]; readonly pathPrefix?: string;
		readonly onDiagnostic?: ((message: string) => void) | undefined});
export class CorpusSectionValidationError extends Error {
	readonly code = "validation_failed";
	constructor() {
		super(`Use a search query of 1 to ${MAX_QUERY_LENGTH} characters without regex`);
		this.name = "CorpusSectionValidationError";
	}
}
const notFound = () => new ReadError("NOT_FOUND", "No such corpus document");
const incomplete = (cause?: unknown) => Object.defineProperty(
	new ReadError("CORPUS_INCOMPLETE", "Corpus section coverage is incomplete"), "cause", {value: cause});
const sameIdentity = (before: Pick<BigIntStats, "dev" | "ino">, after: BigIntStats) => before.dev === after.dev && before.ino === after.ino;
const unchanged = (before: BigIntStats, after: BigIntStats) => sameIdentity(before, after)
	&& before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs;
async function readScopedFile(root: string, path: string, allowed: boolean) {
	const abs = join(root, path);
	const before = await lstat(abs, {bigint: true});
	if (!before.isFile()) throw notFound();
	if (before.nlink > 1n) return null;
	const canonical = await realpath(abs);
	if (relative(root, canonical).split(sep).join("/") !== path) throw notFound();
	const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const opened = await handle.stat({bigint: true});
		if (!opened.isFile() || opened.nlink > 1n || !unchanged(before, opened) || await realpath(abs) !== canonical) throw notFound();
		const body = allowed ? await handle.readFile() : null;
		const after = await handle.stat({bigint: true});
		if (after.nlink > 1n || !unchanged(opened, after)) throw incomplete();
		return {body, mtimeMs: opened.mtimeMs};
	} finally {
		await handle.close();
	}
}

async function readTopicPaths(root: string, slugs: readonly string[], onDiagnostic: ((message: string) => void) | undefined): Promise<string[]> {
	const paths: string[] = [];
	for (const slug of new Set(slugs)) {
		if (!isValidSlug(slug)) continue;
		const manifest = `${TOPICS_DIR}/${slug}.md`;
		try {
			const file = await readScopedFile(root, manifest, true);
			if (!file?.body) throw incomplete();
			const topic = parseTopic(manifest, file.body.toString("utf8"), Number(file.mtimeMs));
			if (topic) for (const path of topic.docs) paths.push(path);
		} catch (error) {
			const code = error instanceof Error && "code" in error && typeof error.code === "string"
				&& /^[A-Z][A-Z0-9_]*$/u.test(error.code) ? error.code : "IO_ERROR";
			if (code !== "ENOENT") onDiagnostic?.(`Could not read corpus topic ${slug} (${code})`);
		}
	}
	return paths;
}

function sectionDocument(path: string, {body, mtimeMs}: {body: Buffer; mtimeMs: bigint}): CorpusSectionDocument {
	const {text, count} = redactPinnedSecrets(body.toString("utf8"));
	return {path, h1: extractH1(text), suffix: detectDocSuffix(path), mtimeMs: Number(mtimeMs),
		content: text, redactions: count, ...(count === 0 && {sha256: createHash("sha256").update(body).digest("hex")})};
}

export function createFileCorpusSectionPort(options: FileCorpusSectionOptions): CorpusSectionPort {
	const legacyScope = normalizeSectionScope(options.kind === "topics" ? undefined : options.definition,
		options.protectedPrefixes, options.canonicalNodeId);
	const {aidbRoot, rootIdentity} = options.corpus;

	async function scopeFor(root: string) {
		if (options.kind !== "topics") return legacyScope;
		const paths = await readTopicPaths(root, options.topicSlugs, options.onDiagnostic);
		return normalizeTopicSectionScope(paths, options.protectedPrefixes, options.canonicalNodeId, options.pathPrefix);
	}

	async function getTopicDocument(clean: string): Promise<CorpusSectionDocument> {
		if (!aidbRoot) throw notFound();
		const root = await realpath(aidbRoot);
		const before = await lstat(root, {bigint: true});
		if (!before.isDirectory() || (rootIdentity && !sameIdentity(rootIdentity, before))) throw notFound();
		if (!sectionAllowsFile(await scopeFor(root), clean)) throw notFound();
		try {
			const file = await readScopedFile(root, clean, true);
			if (!file?.body || !sameIdentity(before, await lstat(root, {bigint: true}))) throw notFound();
			return sectionDocument(clean, {body: file.body, mtimeMs: file.mtimeMs});
		} catch (error) {
			if (error instanceof ReadError && error.code === "NOT_FOUND") throw notFound();
			if (error instanceof Error && "code" in error
				&& ["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].some((code) => error.code === code)) throw notFound();
			throw incomplete(error);
		}
	}

	async function load() {
		if (!aidbRoot || (options.kind !== "topics" && legacyScope.kind === "denied")) throw notFound();
		try {
			const root = await realpath(aidbRoot);
			const expectedRoot = rootIdentity ?? (options.kind === "topics" ? await lstat(root, {bigint: true}) : undefined);
			const scope = await scopeFor(root);
			const docs: Corpus["docs"] = [];
			const bodies = new Map<string, string>();
			const metadata = new Map<string, {redactions: number; sha256?: string}>();
			async function walk(dir: string, prefix: string): Promise<void> {
				const before = await lstat(dir, {bigint: true});
				if (!before.isDirectory() || await realpath(dir) !== dir
					|| (!prefix && expectedRoot && !sameIdentity(expectedRoot, before))) throw incomplete();
				for (const entry of await readdir(dir, {withFileTypes: true})) {
					if (entry.isSymbolicLink()) continue;
					const path = prefix + entry.name;
					if (entry.isDirectory() && sectionMayContainDocs(scope, path)) await walk(join(dir, entry.name), `${path}/`);
					if (!entry.isFile() || !/\.md$/iu.test(path) || !sectionAllowsFile(scope, path)) continue;
					const file = await readScopedFile(root, path, typeof safeMarkdownPath(path) === "string");
					if (!file?.body) continue;
					const {content, redactions, sha256, ...doc} = sectionDocument(path, {body: file.body, mtimeMs: file.mtimeMs});
					metadata.set(path, {redactions, ...(sha256 !== undefined && {sha256})});
					docs.push({...doc, basename: entry.name, jiraKeys: []});
					bodies.set(`${root}/${path}`, content);
				}
				if (!unchanged(before, await lstat(dir, {bigint: true})) || await realpath(dir) !== dir) throw incomplete();
			}
			if (scope.kind === "allowed") await walk(root, "");
			docs.sort((left, right) => left.path < right.path ? -1 : 1);
			return {root, docs, bodies, topics: [], coverageFailures: [], scopeFingerprint: computeScopeFingerprint(scope), metadata};
		} catch (error) {
			throw incomplete(error);
		}
	}
	return {
		async search(request) {
			if (!request || typeof request !== "object" || "regex" in request || typeof request.query !== "string" || !request.query.trim()
				|| Array.from(request.query).length > MAX_QUERY_LENGTH
				|| (request.limit !== undefined && (!Number.isSafeInteger(request.limit) || request.limit < 1))) {
				throw new CorpusSectionValidationError();
			}
			return searchSectionCorpus(await load(), request.query, request.limit, options.embedding);
		},
		async get(path) {
			const clean = safeMarkdownPath(path);
			if (typeof clean !== "string") throw notFound();
			if (options.kind === "topics") return getTopicDocument(clean);
			if (!sectionAllowsFile(legacyScope, clean)) throw notFound();
			const corpus = await load();
			const doc = corpus.docs.find((entry) => entry.path.normalize("NFC") === clean);
			const content = doc && corpus.bodies.get(`${corpus.root}/${doc.path}`);
			const metadata = doc && corpus.metadata.get(doc.path);
			if (!doc || content === undefined || !metadata) throw notFound();
			return {path: doc.path, h1: doc.h1, suffix: doc.suffix, mtimeMs: doc.mtimeMs, content, ...metadata};
		},
		async list() {
			return (await load()).docs.map(({path, h1, suffix, mtimeMs}) => ({path, h1, suffix, mtimeMs}));
		},
	};
}
export {computeScopeFingerprint, isPathInSectionScope, normalizeSectionScope, type CorpusSectionScope, type CorpusSectionDefinition} from "./section-scope.ts";
