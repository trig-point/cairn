/*
 * The reranker arm's inputs and checks (task 2.5, research only). Per dev query, the pool is the
 * union of the chosen semantic configuration's top 100 documents and the keyword incumbent's top
 * 100, from fresh engine runs (saved reports keep only 50). Each pooled document carries its three
 * best chunks by first-stage cosine; their texts are recovered on the GPU node by replanning the
 * chunks with the embedding runtime's tokenizer, and each text must hash to the chunk's recorded
 * SHA-256. The parity check holds vLLM's scores to the transformers reference before any scoring.
 */
import {z} from "zod";

import {seededRandom} from "./compare-paired.ts";
import {byCodeUnits} from "./inputs.ts";
import {bestChunks, CHUNKS_PER_DOCUMENT, type ScoredChunk} from "./reranker.ts";
import {SelectionError} from "./selection-errors.ts";

export const RERANK_POOL_SCHEMA_VERSION = 1;
export const RERANK_POOL_DEPTH = 100;
/** D3's parity bound between vLLM and the transformers reference, in absolute score. */
export const PARITY_TOLERANCE = 0.01;
export const PARITY_PAIRS = 50;

const chunkSchema = z.strictObject({name: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/), cosine: z.number()});

const poolSchema = z.strictObject({
	schemaVersion: z.literal(RERANK_POOL_SCHEMA_VERSION),
	createdAt: z.string(),
	corpusManifestDigest: z.string(),
	queriesDigest: z.string(),
	depth: z.literal(RERANK_POOL_DEPTH),
	semantic: z.strictObject({engine: z.string(), adapter: z.string(), adapterDigest: z.string(), set: z.string(), dimension: z.number().int().positive()}),
	keyword: z.strictObject({engine: z.string()}),
	queries: z.array(
		z.strictObject({
			id: z.string(),
			query: z.string(),
			semantic: z.array(z.string()),
			keyword: z.array(z.string()),
			documents: z.array(z.strictObject({doc: z.string(), chunks: z.array(chunkSchema).max(CHUNKS_PER_DOCUMENT)})),
		}),
	),
});

export type RerankPool = z.infer<typeof poolSchema>;
export type PoolQuery = RerankPool["queries"][number];

export function parseRerankPool(text: string, source: string): RerankPool {
	const parsed = poolSchema.safeParse(JSON.parse(text));
	if (!parsed.success) throw new SelectionError("INVALID_ARGUMENTS", `${source}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
	return parsed.data;
}

/** The union in pool order: semantic ranks first, then keyword-only documents in keyword order. */
export function poolDocuments(semantic: readonly string[], keyword: readonly string[], chunksOf: (doc: string) => readonly ScoredChunk[]): PoolQuery["documents"] {
	const union = [...new Set([...semantic.slice(0, RERANK_POOL_DEPTH), ...keyword.slice(0, RERANK_POOL_DEPTH)])];
	return union.map((doc) => ({doc, chunks: bestChunks(chunksOf(doc))}));
}

/** The control on a fresh ranking: it must agree with the saved run as deep as the saved run goes. */
export function assertSameTop(fresh: readonly string[], saved: readonly string[] | undefined, what: string): void {
	if (saved === undefined) throw new SelectionError("FRESH_RUN_DIFFERS", `${what}: the saved run has no ranking for this query, so the fresh one cannot be checked`);
	const reference = saved;
	const depth = Math.min(reference.length, fresh.length);
	for (let position = 0; position < depth; position++) {
		if (fresh[position] !== reference[position]) throw new SelectionError("FRESH_RUN_DIFFERS", `${what}: rank ${position + 1} is ${fresh[position]} fresh and ${reference[position]} in the saved run`);
	}
}

export interface PoolChunkRef {
	readonly queryId: string;
	readonly doc: string;
	readonly chunk: ScoredChunk;
}

export function poolChunkRefs(pool: RerankPool): PoolChunkRef[] {
	return pool.queries.flatMap((query) => query.documents.flatMap((entry) => entry.chunks.map((chunk) => ({queryId: query.id, doc: entry.doc, chunk}))));
}

/**
 * The texts of every pooled chunk, from a replanned chunk set. A pooled chunk the plan lacks, or
 * whose text hashes differently, is refused: the reranker would otherwise score the wrong text.
 */
export function chunkTexts(pool: RerankPool, planned: readonly {readonly name: string; readonly text: string}[], hash: (text: string) => string): Map<string, string> {
	const byName = new Map(planned.map((input) => [input.name, input.text]));
	const texts = new Map<string, string>();
	for (const {chunk} of poolChunkRefs(pool)) {
		if (texts.has(chunk.name)) continue;
		const text = byName.get(chunk.name);
		if (text === undefined) throw new SelectionError("CHUNK_TEXT_MISMATCH", `the replanned set has no chunk ${chunk.name}`);
		if (hash(text) !== chunk.sha256) throw new SelectionError("CHUNK_TEXT_MISMATCH", `${chunk.name} replans to text with SHA-256 ${hash(text)}; the vectors recorded ${chunk.sha256}`);
		texts.set(chunk.name, text);
	}
	return texts;
}

/** A seeded sample of distinct (query, chunk) pairs, the same for every caller with the same seed. */
export function samplePairs(pool: RerankPool, count: number, seed: number): {queryId: string; chunk: string}[] {
	const pairs = [...new Map(poolChunkRefs(pool).map((ref) => [`${ref.queryId}\n${ref.chunk.name}`, {queryId: ref.queryId, chunk: ref.chunk.name}])).values()];
	pairs.sort((left, right) => byCodeUnits(left.queryId, right.queryId) || byCodeUnits(left.chunk, right.chunk));
	const random = seededRandom(seed);
	for (let position = pairs.length - 1; position > 0; position--) {
		const swap = Math.floor(random() * (position + 1));
		[pairs[position], pairs[swap]] = [pairs[swap], pairs[position]];
	}
	return pairs.slice(0, count);
}

export interface PairScore {
	readonly queryId: string;
	readonly chunk: string;
	readonly score: number;
}

export interface ParityResult {
	readonly pairs: number;
	readonly maxAbsoluteDifference: number;
	readonly worst: {readonly queryId: string; readonly chunk: string; readonly vllm: number; readonly reference: number} | null;
	readonly tolerance: number;
	readonly passed: boolean;
}

/**
 * Both files must score exactly the same pairs, at least `minimumPairs` of them, and the largest
 * difference must be within the tolerance.
 */
export function checkParity(vllm: readonly PairScore[], reference: readonly PairScore[], tolerance: number = PARITY_TOLERANCE, minimumPairs: number = PARITY_PAIRS): ParityResult {
	const key = (entry: PairScore) => `${entry.queryId}\n${entry.chunk}`;
	const referenceByKey = new Map(reference.map((entry) => [key(entry), entry.score]));
	if (referenceByKey.size !== reference.length || new Set(vllm.map(key)).size !== vllm.length) throw new SelectionError("INVALID_ARGUMENTS", "a parity file scores one pair twice");
	if (vllm.length !== reference.length || vllm.some((entry) => !referenceByKey.has(key(entry)))) {
		throw new SelectionError("INVALID_ARGUMENTS", `the parity files score different pairs (${vllm.length} and ${reference.length})`);
	}
	if (vllm.length < minimumPairs) throw new SelectionError("INVALID_ARGUMENTS", `the parity files score ${vllm.length} pairs; parity needs ${minimumPairs}`);
	let worst: ParityResult["worst"] = null;
	let maxAbsoluteDifference = -1;
	for (const entry of vllm) {
		const referenceScore = referenceByKey.get(key(entry)) as number;
		// A NaN difference is the worst possible and stays the worst, so a non-number score fails parity.
		const difference = Math.abs(entry.score - referenceScore);
		if (Number.isNaN(maxAbsoluteDifference)) continue;
		if (Number.isNaN(difference) || difference > maxAbsoluteDifference) {
			maxAbsoluteDifference = difference;
			worst = {queryId: entry.queryId, chunk: entry.chunk, vllm: entry.score, reference: referenceScore};
		}
	}
	return {pairs: vllm.length, maxAbsoluteDifference, worst, tolerance, passed: maxAbsoluteDifference <= tolerance};
}

export function nearestRankPercentile(samples: readonly number[], percentile: number): number {
	const sorted = [...samples].sort((left, right) => left - right);
	return sorted[Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1)] ?? Number.NaN;
}
