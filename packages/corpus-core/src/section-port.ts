import {createHash} from "node:crypto";
import {constants, type BigIntStats} from "node:fs";
import {lstat, open, readdir, realpath} from "node:fs/promises";
import {join, relative, sep} from "node:path";
import {detectDocSuffix, extractH1} from "@cairn/core";
import type {Corpus, CorpusOptions} from "./corpus.ts";
import {ReadError} from "./errors.ts";
import type {SearchEmbedding} from "./hybrid.ts";
import {searchSectionCorpus, type SearchHit} from "./read.ts";
import {redactPinnedSecrets} from "./redact.ts";
import {
	computeScopeFingerprint, normalizeSectionScope, safeMarkdownPath, sectionAllowsFile, sectionMayContainDocs,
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
export interface FileCorpusSectionOptions {
	readonly canonicalNodeId: string;
	readonly definition?: CorpusSectionDefinition;
	readonly protectedPrefixes?: readonly string[];
	readonly corpus: CorpusOptions & {aidbRoot: string};
	readonly embedding?: SearchEmbedding;
}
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
	if (before.isFile() && before.nlink > 1n) return null;
	const canonical = await realpath(abs);
	if (!before.isFile() || relative(root, canonical).split(sep).join("/") !== path) throw notFound();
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
export function createFileCorpusSectionPort(options: FileCorpusSectionOptions): CorpusSectionPort {
	const scope = normalizeSectionScope(options.definition, options.protectedPrefixes, options.canonicalNodeId);
	const {aidbRoot, rootIdentity} = options.corpus;
	const scopeFingerprint = computeScopeFingerprint(scope);

	async function load() {
		if (scope.kind === "denied" || !aidbRoot) throw notFound();
		try {
			const root = await realpath(aidbRoot);
			const docs: Corpus["docs"] = [];
			const bodies = new Map<string, string>();
			const metadata = new Map<string, {redactions: number; sha256?: string}>();
			async function walk(dir: string, prefix: string): Promise<void> {
				const before = await lstat(dir, {bigint: true});
				if (!before.isDirectory() || await realpath(dir) !== dir
					|| (!prefix && rootIdentity && !sameIdentity(rootIdentity, before))) throw incomplete();
				for (const entry of await readdir(dir, {withFileTypes: true})) {
					if (entry.isSymbolicLink()) continue;
					const path = prefix + entry.name;
					if (entry.isDirectory() && sectionMayContainDocs(scope, path)) await walk(join(dir, entry.name), `${path}/`);
					if (!entry.isFile() || !/\.md$/iu.test(path) || !sectionAllowsFile(scope, path)) continue;
					const file = await readScopedFile(root, path, typeof safeMarkdownPath(path) === "string");
					if (!file?.body) continue;
					const {body, mtimeMs} = file;
					const {text, count} = redactPinnedSecrets(body.toString("utf8"));
					metadata.set(path, {redactions: count, ...(count === 0 && {sha256: createHash("sha256").update(body).digest("hex")})});
					docs.push({path, basename: entry.name, h1: extractH1(text), suffix: detectDocSuffix(path), jiraKeys: [], mtimeMs: Number(mtimeMs)});
					bodies.set(`${root}/${path}`, text);
				}
				if (!unchanged(before, await lstat(dir, {bigint: true})) || await realpath(dir) !== dir) throw incomplete();
			}
			await walk(root, "");
			docs.sort((left, right) => left.path < right.path ? -1 : 1);
			return {root, docs, bodies, topics: [], coverageFailures: [], scopeFingerprint, metadata};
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
			if (typeof clean !== "string" || !sectionAllowsFile(scope, clean)) throw notFound();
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
