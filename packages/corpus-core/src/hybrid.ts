/*
 * @cairn/mcp: chunked-dense retrieval + Reciprocal Rank Fusion (CAI-118b).
 *
 * The dense half of hybrid search, fused with Stage-A BM25. The spike measured
 * hybrid (BM25 + whole-doc dense + RRF) at 0.89 MRR: semantic precision plus
 * BM25's exact-match recall, beating either alone. Pipeline:
 *
 *   one whole-doc passage per doc (chunk.ts docEmbedText) → content-hash → reuse
 *   cached vectors, embed only the misses (embed.ts + vec-store.ts) → at query
 *   time embed the query, cosine vs every doc vector, MAX-POOL per doc (a no-op
 *   at one-vector-per-doc, but keeps the path ready for multi-vector discovery)
 *   → rank docs → RRF-fuse that ranking with the BM25 ranking.
 *
 * Whole-doc (not chunked) for SEARCH is a measured choice: chunked dense scored
 * WORSE on the search eval (0.80 vs 0.89 MRR). Chunking is the discovery lever
 * (CAI-120), not the search one.
 *
 * Everything degrades to null on embedder failure so searchDocs falls back to
 * BM25: the dense layer is never load-bearing for correctness. The per-Corpus
 * index is memoized (and the build promise cached) so one turn's burst of tool
 * calls embeds at most once.
 */
import type {ParsedDoc} from "@cairn/core";
import {docEmbedText, docSnippetText} from "./chunk.ts";
import type {Corpus} from "./corpus.ts";
import {denseEnabled, EMBED_DIM, embedPassages, embedQuery} from "./embed.ts";
import {indexEntries, type SearchCorpus} from "./search.ts";
import {isHtmlPath} from "./read-path.ts";
import {getCachedVectors, hashChunk, putVectors} from "./vec-store.ts";

const RRF_K = 60;
/** Top-N from each ranker fed into RRF. Measured: depth 20 (the spike's value)
 *  beats depth 50 on the search eval: a deeper dense list lets "present-in-both-
 *  but-mediocre" docs leapfrog a BM25-strong/semantically-weak named doc out of
 *  the top-k, costing tail recall (named@10 0.84 → 0.89, hit@10 0.96 → 0.98 at
 *  depth 20) for no hit@1/MRR gain. */
const CANDIDATE_DEPTH = 20;

interface ChunkRec {
	docIdx: number;
	vec: Float32Array;
	text: string;
}

export interface VecIndex {
	docs: ReadonlyArray<ParsedDoc>;
	chunks: ChunkRec[];
}

const indexCache = new WeakMap<Corpus["bodies"], Map<string, Promise<VecIndex | null>>>();

export type SearchEmbedding = Readonly<{passages: typeof embedPassages; query: typeof embedQuery}>;

export const defaultSearchEmbedding: SearchEmbedding = {passages: embedPassages, query: embedQuery};
const validVector = (vector: Float32Array) => vector instanceof Float32Array
	&& vector.length === EMBED_DIM && vector.every(Number.isFinite);
const validBatch = (vectors: Float32Array[], count: number) => vectors.length === count && Array.from(vectors).every(validVector);

/** Stats from the most recent dense index BUILD (not a cache-hit reuse), for
 *  index_status (CAI-133). `cacheHits` = distinct chunk vectors already in the
 *  on-disk cache; `misses` = newly embedded this build. Null until a build runs. */
export interface VecBuildStats {
	distinctChunks: number;
	cacheHits: number;
	misses: number;
}
let lastBuildStats: VecBuildStats | null = null;

export function getLastVecBuildStats(): VecBuildStats | null {
	return lastBuildStats;
}

/** Build-or-reuse the dense index for a Corpus (the build promise is cached, so
 *  concurrent callers in one turn share a single embed pass). Returns null when
 *  the dense layer is disabled or the embedder is unavailable. */
export function getVecIndex(corpus: SearchCorpus, embed = embedPassages): Promise<VecIndex | null> {
	const entries = indexEntries(indexCache, corpus.bodies);
	const key = corpus.scopeFingerprint ?? "global";
	let p = entries.get(key);
	if (!p) {
		p = buildVecIndex(corpus, embed);
		entries.set(key, p);
		const pending = p;
		void pending.catch(() => {
			if (entries.get(key) === pending) entries.delete(key);
		});
	}
	return p;
}

async function buildVecIndex(corpus: SearchCorpus, embed: SearchEmbedding["passages"]): Promise<VecIndex | null> {
	if (!denseEnabled()) return null;

	// One whole-doc passage per doc (search uses whole-doc dense: measured
	// better than chunked for retrieval; see chunk.ts). `embedText` is the
	// vector's identity (content-hashed + embedded); `snippetText` is the clean
	// display text shown for a semantic-only hit.
	const embedTexts: string[] = [];
	const snippetTexts: string[] = [];
	const owner: number[] = [];
	const hashes: string[] = [];
	for (let i = 0; i < corpus.docs.length; i++) {
		const document = corpus.docs[i];
		const body = corpus.bodies.get(`${corpus.root}/${document.path}`) ?? "";
		const isHtml = isHtmlPath(document.path);
		embedTexts.push(docEmbedText(body, isHtml ? document.h1 ?? "" : undefined));
		snippetTexts.push(docSnippetText(body, isHtml));
		owner.push(i);
		hashes.push(hashChunk(embedTexts[embedTexts.length - 1]));
	}
	if (embedTexts.length === 0) return {docs: corpus.docs, chunks: []};

	const scoped = corpus.scopeFingerprint !== undefined;
	const distinct = [...new Set(hashes)];
	const cached = scoped ? new Map<string, Float32Array>() : getCachedVectors(distinct);
	const missing = distinct.filter((h) => !cached.has(h));
	if (missing.length > 0) {
		const hashToText = new Map(hashes.map((hash, index) => [hash, embedTexts[index]]));
		const missTexts = missing.map((h) => hashToText.get(h) as string);
		const vecs = await embed(missTexts);
		if (vecs === null || (scoped && !validBatch(vecs, missing.length))) return null;
		const toPut = missing.map((hash, index) => ({hash, vec: vecs[index]}));
		toPut.forEach(({hash, vec}) => cached.set(hash, vec));
		if (!scoped) putVectors(toPut);
	}
	if (!scoped) lastBuildStats = {distinctChunks: distinct.length, cacheHits: distinct.length - missing.length, misses: missing.length};

	const chunks: ChunkRec[] = [];
	for (let i = 0; i < embedTexts.length; i++) {
		const vec = cached.get(hashes[i]);
		if (vec) chunks.push({docIdx: owner[i], vec, text: snippetTexts[i]});
	}
	return {docs: corpus.docs, chunks};
}

export interface DenseHit {
	docIdx: number;
	/** Max cosine over the doc's chunks (vectors are L2-normalized → dot = cos). */
	score: number;
	/** Text of the best-matching chunk: used as a snippet for semantic-only hits. */
	bestChunkText: string;
}

/** Rank docs by max-pooled cosine of their chunks against the query. Null if the
 *  query can't be embedded (degrade to BM25). */
export async function denseRank(index: VecIndex, query: string, embed = defaultSearchEmbedding.query, scoped = false): Promise<DenseHit[] | null> {
	const q = await embed(query);
	if (q === null || (scoped && !validVector(q))) return null;
	const best = new Map<number, {score: number; text: string}>();
	for (const c of index.chunks) {
		const v = c.vec;
		let dot = 0;
		for (let i = 0; i < v.length; i++) dot += v[i] * q[i];
		const cur = best.get(c.docIdx);
		if (!cur || dot > cur.score) best.set(c.docIdx, {score: dot, text: c.text});
	}
	const hits: DenseHit[] = [];
	for (const [docIdx, {score, text}] of best) hits.push({docIdx, score, bestChunkText: text});
	hits.sort((a, b) => b.score - a.score);
	return hits;
}

/** Reciprocal Rank Fusion over ordered path lists, returning each surviving path
 *  with its fused score (Σ 1/(RRF_K + rank) across the lists it appears in, rank
 *  1-based), sorted descending. Each list truncated to CANDIDATE_DEPTH. */
export function rrfFuseScored(lists: string[][]): {path: string; score: number}[] {
	const score = new Map<string, number>();
	for (const list of lists) {
		const top = list.slice(0, CANDIDATE_DEPTH);
		for (let i = 0; i < top.length; i++) {
			score.set(top[i], (score.get(top[i]) ?? 0) + 1 / (RRF_K + i + 1));
		}
	}
	return [...score.entries()].sort((a, b) => b[1] - a[1]).map(([path, s]) => ({path, score: s}));
}
