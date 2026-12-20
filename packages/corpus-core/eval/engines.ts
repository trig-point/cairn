/*
 * Named engine configurations: the seam later tasks add engines to. Each configuration specifies which
 * retrievers it enables, the expected embedding, and how the spawned MCP serves it, then opens a
 * session that ranks each query per retriever.
 *
 * Today's engine is ranked in process from the same building blocks `searchHybrid` in `read.ts` uses,
 * because the tool returns only the fused top 20 and no per-retriever view. The run then checks the
 * MCP's own `aidb_search` answer against the in-process ranking, so the two cannot drift silently.
 *
 * `fts5-keyword` (CAI-2381) is the FTS5 keyword index of design D6, built in process from the corpus.
 * Nothing serves it through the MCP yet, so its configuration has `mcp: null` and its report times
 * the ranking in process.
 */
import {loadCorpus, type Corpus} from "../src/corpus.ts";
import {docEmbedText} from "../src/chunk.ts";
import {EMBED_DIM, EMBED_MODEL_ID, denseEnabled, embedPassages, embedderUnavailable} from "../src/embed.ts";
import {formatCorpusCoverageFailures} from "../src/errors.ts";
import {denseRank, getVecIndex, rrfFuseScored, type VecIndex} from "../src/hybrid.ts";
import {getBm25Index, scoreBm25} from "../src/search.ts";
import type {KeywordSearchSettings} from "../src/search-keyword.ts";

import {bakeoffEngineConfigs} from "./bakeoff-engine.ts";
import type {EmbeddingProbe, EngineConfig, EngineSession, Rankings, RetrieverName} from "./engine-types.ts";
import {EvalError} from "./errors.ts";
import {openFts5Index, rankFts5, type Fts5Granularity} from "./fts5-engine.ts";
import {localEngineConfigs} from "./local-engine.ts";

// Re-exported so every importer of the registry keeps importing the shapes from here.
export {RETRIEVERS} from "./engine-types.ts";
export type {EmbeddingIdentity, EmbeddingProbe, EngineConfig, EngineSession, McpServing, Rankings, RetrieverName, SessionEmbedding} from "./engine-types.ts";

/** Rankings are saved this deep so a baseline can be rescored against labels added later. */
export const SAVED_DEPTH = 50;

export const PROBE_DOCUMENTS = 5;
/** The same runtime and model artifact reproduce a vector at cosine 0.999 or above (design D12). */
export const PROBE_MIN_COSINE = 0.999;

export interface ProbeSample {
	readonly path: string;
	readonly text: string;
	readonly cached: Float32Array;
}

export type PassageEmbedder = (texts: string[]) => Promise<Float32Array[] | null>;

export function cosine(left: Float32Array, right: Float32Array): number {
	let dot = 0;
	let leftNorm = 0;
	let rightNorm = 0;
	for (let position = 0; position < left.length; position++) {
		dot += left[position] * right[position];
		leftNorm += left[position] * left[position];
		rightNorm += right[position] * right[position];
	}
	return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

/**
 * The vector store records no model, so the only evidence the cached vectors came from the
 * configured model is that the live embedder reproduces them. A vector of another length, or a
 * zero vector whose cosine is NaN, counts as cosine 0, since NaN fails every comparison.
 */
export async function probeCachedVectors(samples: readonly ProbeSample[], embed: PassageEmbedder): Promise<EmbeddingProbe> {
	if (samples.length === 0) throw new EvalError("EMPTY_INDEX", "no cached vectors to probe");
	const fresh = await embed(samples.map((sample) => sample.text));
	if (fresh === null || fresh.length !== samples.length) {
		throw new EvalError("EMBEDDER_UNAVAILABLE", "the live embedder could not re-embed the probe documents");
	}
	let minCosine = Infinity;
	let worstDocument = samples[0].path;
	samples.forEach((sample, index) => {
		const raw = fresh[index].length === sample.cached.length ? cosine(fresh[index], sample.cached) : 0;
		const similarity = Number.isFinite(raw) ? raw : 0;
		if (similarity < minCosine) {
			minCosine = similarity;
			worstDocument = sample.path;
		}
	});
	return {documents: samples.length, minCosine, worstDocument};
}

export function probeSamples(corpus: Corpus, index: VecIndex): ProbeSample[] {
	return index.chunks
		.map((chunk) => ({path: index.docs[chunk.docIdx].path, cached: chunk.vec}))
		.sort((left, right) => (left.path < right.path ? -1 : 1))
		.slice(0, PROBE_DOCUMENTS)
		.map((sample) => {
			const body = corpus.bodies.get(`${corpus.root}/${sample.path}`);
			// Re-embedding empty text would falsely report a healthy cache as a model mismatch.
			if (body === undefined) throw new EvalError("PROBE_DOCUMENT_MISSING", `${sample.path} has a cached vector and no loaded body to re-embed`);
			return {...sample, text: docEmbedText(body)};
		});
}

function keywordRanking(corpus: Corpus, query: string): string[] {
	return scoreBm25(getBm25Index(corpus), query)
		.sort((left, right) => right.score - left.score || right.doc.mtimeMs - left.doc.mtimeMs)
		.map((scored) => scored.doc.path);
}

async function semanticRanking(index: VecIndex, query: string): Promise<string[]> {
	const hits = await denseRank(index, query);
	if (hits === null) throw new EvalError("EMBEDDER_UNAVAILABLE", `the embedder failed while embedding the query "${query}"`);
	return hits.map((hit) => index.docs[hit.docIdx].path);
}

function denseRefusal(): string {
	return embedderUnavailable() ? "the embedder failed to load in this process" : "CAIRN_DISABLE_DENSE=1 is set";
}

async function openTodaySession(corpusRoot: string, retrievers: readonly RetrieverName[]): Promise<EngineSession> {
	const corpus = await loadCorpus({aidbRoot: corpusRoot, forceFresh: true});
	if (corpus.coverageFailures.length > 0) {
		throw new EvalError("CORPUS_INCOMPLETE", formatCorpusCoverageFailures(corpus.coverageFailures, corpus.root));
	}
	const needsVectors = retrievers.includes("semantic") || retrievers.includes("fused");
	let index: VecIndex | null = null;
	if (needsVectors && corpus.docs.length > 0) {
		if (!denseEnabled()) throw new EvalError("EMBEDDER_UNAVAILABLE", `semantic search is off: ${denseRefusal()}`);
		index = await getVecIndex(corpus);
		if (index === null) throw new EvalError("EMBEDDER_UNAVAILABLE", `the dense index could not be built: ${denseRefusal()}`);
	}
	const vectors = index?.chunks ?? [];
	return {
		documentCount: corpus.docs.length,
		embedding:
			index === null
				? null
				: {
						vectorCount: vectors.length,
						storedDimensions: [...new Set(vectors.map((chunk) => chunk.vec.length))].sort((left, right) => left - right),
						probe: await probeCachedVectors(probeSamples(corpus, index), embedPassages),
					},
		async rank(query) {
			const rankings: Rankings = {};
			const keyword = keywordRanking(corpus, query);
			if (retrievers.includes("keyword")) rankings.keyword = keyword.slice(0, SAVED_DEPTH);
			if (index === null) return rankings;
			const semantic = await semanticRanking(index, query);
			if (retrievers.includes("semantic")) rankings.semantic = semantic.slice(0, SAVED_DEPTH);
			if (retrievers.includes("fused")) {
				rankings.fused = rrfFuseScored([keyword, semantic]).slice(0, SAVED_DEPTH).map((entry) => entry.path);
			}
			return rankings;
		},
	};
}

const todayHybrid: EngineConfig = {
	name: "today",
	description: "Today's aidb_search: BM25 and whole-document bge-small vectors fused by RRF k 60 at depth 20 (read.ts searchHybrid)",
	retrievers: ["keyword", "semantic", "fused"],
	embedding: {model: EMBED_MODEL_ID, dimension: EMBED_DIM},
	mcp: {searchMode: "hybrid", matches: "fused", environment: {}},
	open: (corpusRoot) => openTodaySession(corpusRoot, ["keyword", "semantic", "fused"]),
};

const todayKeyword: EngineConfig = {
	name: "today-keyword",
	description: "Today's aidb_search with the dense layer off: BM25 only, as served in keyword-only mode",
	retrievers: ["keyword"],
	embedding: null,
	mcp: {searchMode: "keyword-only", matches: "keyword", environment: {CAIRN_DISABLE_DENSE: "1"}},
	open: (corpusRoot) => openTodaySession(corpusRoot, ["keyword"]),
};

/** The `fts_text` column weights and inner RRF k chosen on the dev split (`eval/fts5-tune.ts`). */
export const FTS5_KEYWORD_SETTINGS: KeywordSearchSettings = {
	weights: {title: 1, meta: 4, headings: 1, body: 1},
	rrfK: 10,
	exactWeight: 0.25,
	depth: 100,
};

const fts5Keyword: EngineConfig = {
	name: "fts5-keyword",
	description: "FTS5 keyword index (design D6): fts_text and fts_exact per chunk, documents ranked by their best chunk, the two tables fused by RRF",
	retrievers: ["keyword"],
	embedding: null,
	mcp: null,
	open: (corpusRoot) => openFts5Session(corpusRoot, "best-chunk", FTS5_KEYWORD_SETTINGS),
};

/** The whole-document variant's settings, chosen on the dev split by the same grid (`--granularity whole-document`). */
export const FTS5_DOCUMENT_SETTINGS: KeywordSearchSettings = {
	weights: {title: 6, meta: 1, headings: 1, body: 1},
	rrfK: 10,
	exactWeight: 0.25,
	depth: 100,
};

const fts5KeywordDocument: EngineConfig = {
	name: "fts5-keyword-document",
	description: "The fts5-keyword tables with one row per document instead of per chunk, so documents rank by whole-document bm25(); an option for task 2.5 to measure against D6's best chunk",
	retrievers: ["keyword"],
	embedding: null,
	mcp: null,
	open: (corpusRoot) => openFts5Session(corpusRoot, "whole-document", FTS5_DOCUMENT_SETTINGS),
};

async function openFts5Session(corpusRoot: string, granularity: Fts5Granularity, settings: KeywordSearchSettings): Promise<EngineSession> {
	const {index, documentCount, close} = await openFts5Index(corpusRoot, granularity);
	return {
		documentCount,
		embedding: null,
		indexBuildMs: index.stats.buildMs,
		rank: (query) => Promise.resolve({keyword: rankFts5(index, query, settings, SAVED_DEPTH)}),
		close: () => Promise.resolve(close()),
	};
}

const ENGINE_CONFIGS: readonly EngineConfig[] = [todayHybrid, todayKeyword, fts5Keyword, fts5KeywordDocument, ...bakeoffEngineConfigs(SAVED_DEPTH), ...localEngineConfigs(SAVED_DEPTH)];

export function engineNames(): string[] {
	return ENGINE_CONFIGS.map((config) => config.name);
}

export function resolveEngine(name: string): EngineConfig {
	const config = ENGINE_CONFIGS.find((candidate) => candidate.name === name);
	if (config === undefined) {
		throw new EvalError("UNKNOWN_ENGINE", `no engine configuration named "${name}"; known: ${engineNames().join(", ")}`);
	}
	return config;
}
