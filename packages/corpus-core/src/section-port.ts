import {relative, sep} from "node:path";
import {loadCorpus, type Corpus, type CorpusOptions} from "./corpus.ts";
import {ReadError} from "./errors.ts";
import type {SearchEmbedding} from "./hybrid.ts";
import {readMarkdownDoc, searchSectionCorpus, type GetDocResult, type SearchHit} from "./read.ts";
import {
	isPathInSectionScope, normalizeSectionScope, scopedMarkdownPath, sectionDirectoryMayContainDocs,
	type CorpusSectionDefinition,
} from "./section-scope.ts";

export {computeScopeFingerprint, isPathInSectionScope, normalizeSectionScope, type CorpusSectionDefinition, type CorpusSectionScope} from "./section-scope.ts";

const MAX_QUERY_LENGTH = 512;

export interface CorpusSectionSearchRequest {
	readonly query: string;
	readonly limit?: number;
}

export type CorpusSectionSearchHit = SearchHit & {score: number};
export type CorpusSectionDocument = Pick<GetDocResult, "path" | "content" | "h1" | "suffix" | "mtimeMs" | "redactions">;
export type CorpusSectionListEntry = Pick<CorpusSectionDocument, "path" | "h1" | "suffix" | "mtimeMs">;

export interface CorpusSectionPort {
	search(request: CorpusSectionSearchRequest): Promise<CorpusSectionSearchHit[]>;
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

function notFound(): ReadError {
	return new ReadError("NOT_FOUND", "No such corpus document");
}

function incomplete(): ReadError {
	return new ReadError("CORPUS_INCOMPLETE", "Corpus section coverage is incomplete");
}

function validateSearch(request: CorpusSectionSearchRequest): void {
	if (typeof request !== "object" || request === null || "regex" in request
		|| typeof request.query !== "string" || request.query.trim().length === 0
		|| request.query.length > MAX_QUERY_LENGTH
		|| (request.limit !== undefined && (!Number.isSafeInteger(request.limit) || request.limit < 1))) {
		throw new CorpusSectionValidationError();
	}
}

/** Bind an operator-selected section to the local canonical host and its corpus root. */
export function createFileCorpusSectionPort(options: FileCorpusSectionOptions): CorpusSectionPort {
	const scope = normalizeSectionScope(options.definition, options.protectedPrefixes, options.canonicalNodeId);
	const source = {...options.corpus};
	const embedding = options.embedding;
	const views = new WeakMap<Corpus["bodies"], Corpus>();
	const allowed = (path: string) => isPathInSectionScope(scope, path);

	function assertComplete(corpus: Corpus): void {
		if (corpus.coverageFailures.some((failure) => {
			const path = relative(corpus.root, failure.path).split(sep).join("/");
			return failure.operation === "readdir" ? sectionDirectoryMayContainDocs(scope, path) : allowed(path);
		})) throw incomplete();
	}

	async function load(): Promise<Corpus> {
		if (scope.kind === "denied" || !source.aidbRoot) throw notFound();
		try {
			return await loadCorpus(source);
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			throw incomplete();
		}
	}

	async function view(): Promise<Corpus> {
		const corpus = await load();
		assertComplete(corpus);
		const cached = views.get(corpus.bodies);
		if (cached !== undefined) return cached;
		const docs = corpus.docs.filter(({path}) => allowed(path)).sort((left, right) =>
			left.path === right.path ? 0 : left.path < right.path ? -1 : 1);
		const bodies = new Map<string, string>();
		for (const doc of docs) {
			const key = `${corpus.root}/${doc.path}`;
			const body = corpus.bodies.get(key);
			if (body === undefined) throw incomplete();
			bodies.set(key, body);
		}
		const scoped = {root: corpus.root, docs, bodies, topics: [], coverageFailures: []};
		views.set(corpus.bodies, scoped);
		return scoped;
	}

	return {
		async search(request) {
			validateSearch(request);
			return searchSectionCorpus(await view(), request.query, request.limit, embedding);
		},
		async get(path) {
			const clean = scopedMarkdownPath(path);
			if (typeof clean !== "string" || !allowed(clean)) throw notFound();
			const corpus = await load();
			let doc: GetDocResult;
			try {
				doc = await readMarkdownDoc(clean, corpus, true, allowed);
			} catch (error) {
				if (!(error instanceof Error)) throw error;
				throw notFound();
			}
			assertComplete(corpus);
			const {h1, suffix, mtimeMs, content, redactions} = doc;
			return {path: doc.path, h1, suffix, mtimeMs, content, redactions};
		},
		async list() {
			return (await view()).docs.map(({path, h1, suffix, mtimeMs}) => ({path, h1, suffix, mtimeMs}));
		},
	};
}
