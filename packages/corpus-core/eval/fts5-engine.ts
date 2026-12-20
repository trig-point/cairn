/*
 * The FTS5 keyword engine (CAI-2381, design D6): builds one generation of the search store from a
 * corpus with `chunkForSearch`, publishes it, reads it back, and ranks queries through the store's
 * keyword retriever. The store lives in a temporary directory removed on close.
 *
 * The keyword tier has no embedding model, so chunks are sized by an approximate subword count (a
 * run of up to four letters or digits, or one other non-space character, is a token). Task 2.5
 * replaces it with the chosen model's tokenizer.
 *
 * Granularity `best-chunk` is design D6 and D7: documents rank by their best chunk. `whole-document`
 * indexes each document as one row (its body from the first section on), an option task 2.5 scores
 * against D6 by measurement; nothing outside eval/ uses it.
 */
import {mkdtempSync, rmSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {performance} from "node:perf_hooks";

import {loadCorpus, type Corpus} from "../src/corpus.ts";
import {formatCorpusCoverageFailures} from "../src/errors.ts";
import {chunkForSearch, renderChunkHeader, SEARCH_CHUNKER_VERSION, type SearchChunk, type TokenCounter} from "../src/search-chunks.ts";
import {KEYWORD_INDEX_VERSION, type KeywordSearchSettings} from "../src/search-keyword.ts";
import {KEYWORD_FRONTMATTER_POLICY_VERSION, keywordDocumentFields} from "../src/search-keyword-fields.ts";
import {openSearchStoreReader, openSearchStoreWriter, type SearchDocumentInput, type SearchIndexIdentity, type SearchStoreReader} from "../src/search-store.ts";

import {EvalError} from "./errors.ts";

const SUBWORD = /[\p{L}\p{N}]{1,4}|[^\s\p{L}\p{N}]/gu;

export const approximateSubwordCounter: TokenCounter = {
	countTokens: (text) => text.match(SUBWORD)?.length ?? 0,
};

export const FTS5_TARGET_TOKENS = 512;

export type Fts5Granularity = "best-chunk" | "whole-document";

export const FTS5_IDENTITY: SearchIndexIdentity = {
	adapter: null,
	chunkerVersion: SEARCH_CHUNKER_VERSION,
	targetTokens: FTS5_TARGET_TOKENS,
	tokenizer: "approximate-subword/1",
	canonicalizerVersion: "none/1",
	frontmatterPolicyVersion: KEYWORD_FRONTMATTER_POLICY_VERSION,
	keywordSchemaVersion: KEYWORD_INDEX_VERSION,
};

const WHOLE_DOCUMENT_IDENTITY: SearchIndexIdentity = {...FTS5_IDENTITY, chunkerVersion: `${SEARCH_CHUNKER_VERSION}+whole-document/1`};

export function fts5Identity(granularity: Fts5Granularity): SearchIndexIdentity {
	return granularity === "best-chunk" ? FTS5_IDENTITY : WHOLE_DOCUMENT_IDENTITY;
}

const BATCH_DOCUMENTS = 200;

export interface Fts5BuildStats {
	documents: number;
	chunks: number;
	distinctChunks: number;
	textRows: number;
	exactRows: number;
	emptyDocuments: number;
	/** Paths whose frontmatter could not be read; they are indexed with empty meta fields. */
	unreadableFrontmatter: readonly string[];
	buildMs: number;
	storeBytes: number;
}

export interface Fts5Index {
	readonly storePath: string;
	readonly generationId: number;
	readonly reader: SearchStoreReader;
	readonly stats: Fts5BuildStats;
}

/**
 * One chunk holding the document's body from its first section to the end, rendered under a header
 * with no section. The text is that raw slice, so window overlap is not repeated.
 */
export function wholeDocumentChunks(path: string, content: string, title: string | null, chunks: readonly SearchChunk[]): SearchChunk[] {
	const first = chunks[0];
	const last = chunks.at(-1);
	if (first === undefined || last === undefined) return [];
	const range = {start: first.sectionRange.start, end: last.sectionRange.end};
	const text = content.slice(range.start, range.end);
	const rendered = `${renderChunkHeader(path, title, [])}\n\n${text}`;
	return [{ordinal: 0, headingChain: [], sectionRange: range, textRange: range, text, rendered, tokenCount: approximateSubwordCounter.countTokens(rendered), oversize: false}];
}

/** Documents of a loaded corpus as the store takes them, sorted by path. */
export function corpusDocuments(corpus: Corpus, granularity: Fts5Granularity): {documents: SearchDocumentInput[]; unreadableFrontmatter: string[]} {
	const unreadableFrontmatter: string[] = [];
	const documents = corpus.docs
		.map((doc) => doc.path)
		.sort()
		.map((path) => {
			const content = corpus.bodies.get(`${corpus.root}/${path}`);
			if (content === undefined) throw new EvalError("CORPUS_INCOMPLETE", `${path} is listed with no loaded body`);
			const chunked = chunkForSearch({path, content, tokenizer: approximateSubwordCounter, targetTokens: FTS5_TARGET_TOKENS});
			const fields = keywordDocumentFields(content);
			if (fields.error !== null) unreadableFrontmatter.push(path);
			const title = chunked.status === "chunked" ? chunked.title : null;
			const chunks = granularity === "best-chunk" ? chunked.chunks : wholeDocumentChunks(path, content, title, chunked.chunks);
			return {path, title, fields: fields.fields, chunks};
		});
	return {documents, unreadableFrontmatter};
}

/** Build, publish and read back one generation; a read-back that disagrees with the input refuses. */
export function buildFts5Generation(
	storePath: string,
	documents: readonly SearchDocumentInput[],
	corpusState: string,
	granularity: Fts5Granularity,
): {generationId: number; buildMs: number} {
	const started = performance.now();
	const writer = openSearchStoreWriter(storePath, fts5Identity(granularity));
	let generationId: number;
	try {
		const build = writer.beginBuild(corpusState);
		for (let start = 0; start < documents.length; start += BATCH_DOCUMENTS) build.addDocuments(documents.slice(start, start + BATCH_DOCUMENTS));
		generationId = build.publish().generationId;
	} finally {
		writer.close();
	}
	return {generationId, buildMs: performance.now() - started};
}

export function readBack(reader: SearchStoreReader, documents: readonly SearchDocumentInput[]): Omit<Fts5BuildStats, "buildMs" | "storeBytes" | "unreadableFrontmatter"> & {generationId: number} {
	const state = reader.published();
	if (state.state !== "published") throw new EvalError("EMPTY_INDEX", "the build published nothing");
	const {generationId, documentCount, chunkCount} = state.generation;
	const chunks = documents.reduce((total, document) => total + document.chunks.length, 0);
	if (documentCount !== documents.length || chunkCount !== chunks) {
		throw new EvalError("INDEX_READBACK_MISMATCH", `read back ${documentCount} documents and ${chunkCount} chunks; built ${documents.length} and ${chunks}`);
	}
	const distinctChunks = new Set(reader.keywordRows(generationId).map((row) => row.chunkId)).size;
	const counts = reader.keywordIndexCounts(generationId);
	if (counts.text !== distinctChunks || counts.exact !== distinctChunks) {
		throw new EvalError("INDEX_READBACK_MISMATCH", `keyword tables hold ${counts.text} and ${counts.exact} rows for ${distinctChunks} distinct chunks`);
	}
	return {
		generationId,
		documents: documentCount,
		chunks: chunkCount,
		distinctChunks,
		textRows: counts.text,
		exactRows: counts.exact,
		emptyDocuments: documents.filter((document) => document.chunks.length === 0).length,
	};
}

/** Load the corpus, build its index in a temporary store, and keep a reader open on it. */
export async function openFts5Index(corpusRoot: string, granularity: Fts5Granularity): Promise<{index: Fts5Index; documentCount: number; close: () => void}> {
	const corpus = await loadCorpus({aidbRoot: corpusRoot, forceFresh: true});
	if (corpus.coverageFailures.length > 0) throw new EvalError("CORPUS_INCOMPLETE", formatCorpusCoverageFailures(corpus.coverageFailures, corpus.root));
	const {documents, unreadableFrontmatter} = corpusDocuments(corpus, granularity);
	const directory = mkdtempSync(join(tmpdir(), "cairn-fts5-eval-"));
	const storePath = join(directory, "search.db");
	try {
		const {buildMs} = buildFts5Generation(storePath, documents, `eval:${corpus.root}`, granularity);
		const reader = openSearchStoreReader(storePath, fts5Identity(granularity));
		let readBackResult: ReturnType<typeof readBack>;
		let storeBytes: number;
		try {
			readBackResult = readBack(reader, documents);
			storeBytes = statSync(storePath).size;
		} catch (error) {
			// The caller never receives `close` on this path, so the handle would outlive the deleted store.
			reader.close();
			throw error;
		}
		const {generationId, ...counts} = readBackResult;
		return {
			index: {storePath, generationId, reader, stats: {...counts, unreadableFrontmatter, buildMs, storeBytes}},
			documentCount: documents.length,
			close: () => {
				reader.close();
				rmSync(directory, {recursive: true, force: true});
			},
		};
	} catch (error) {
		rmSync(directory, {recursive: true, force: true});
		throw error;
	}
}

export function rankFts5(index: Fts5Index, query: string, settings: KeywordSearchSettings, depth: number): string[] {
	return index.reader
		.keywordSearch(index.generationId, query, settings)
		.slice(0, depth)
		.map((hit) => hit.path);
}
