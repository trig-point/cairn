/*
 * Paired runs built from a rerank pool (task 2.5, research only): the semantic first stage, the
 * fused list (RRF k 60, 1:1, both legs at depth 100) and each reranker's order over the union pool.
 * They feed the judging pool and the paired comparisons, so a pool query without a dev split, a
 * score file with a repeated or out-of-range pair, or a pooled chunk without a score is refused.
 */
import {z} from "zod";

import {rrfFuse} from "./bakeoff-engine.ts";
import type {PairedRun} from "./compare-paired.ts";
import {RETRIEVERS, type RetrieverName} from "./engine-types.ts";
import {SPLITS, type EvalQuery} from "./inputs.ts";
import {rankByBestChunk} from "./reranker.ts";
import {RERANK_POOL_DEPTH, type PairScore, type RerankPool} from "./rerank-pool.ts";
import {SelectionError} from "./selection-errors.ts";

/** D3's fused list: reciprocal-rank fusion, constant 60, both legs weighted equally. */
export const FUSED_RRF_K = 60;

export type RerankScores = ReadonlyMap<string, number>;

function scoreKey(queryId: string, chunk: string): string {
	return JSON.stringify([queryId, chunk]);
}

/** One `{queryId, chunk, score}` object per line, as `rerank-score` and the reference scorer write them. */
export function parseRerankScoreRows(text: string, source: string): PairScore[] {
	const seen = new Set<string>();
	const rows: PairScore[] = [];
	text.split("\n").forEach((line, index) => {
		if (line.trim().length === 0) return;
		const row = JSON.parse(line) as {queryId?: unknown; chunk?: unknown; score?: unknown};
		const where = `${source}:${index + 1}`;
		if (typeof row.queryId !== "string" || typeof row.chunk !== "string" || typeof row.score !== "number") throw new SelectionError("RERANKER_RESPONSE_INVALID", `${where} is not a {queryId, chunk, score} row`);
		if (!(row.score >= 0 && row.score <= 1)) throw new SelectionError("RERANKER_RESPONSE_INVALID", `${where} scores ${row.score}, outside [0, 1]`);
		const key = scoreKey(row.queryId, row.chunk);
		if (seen.has(key)) throw new SelectionError("RERANKER_RESPONSE_INVALID", `${where} repeats ${row.queryId} ${row.chunk}`);
		seen.add(key);
		rows.push({queryId: row.queryId, chunk: row.chunk, score: row.score});
	});
	return rows;
}

export function parseRerankScores(text: string, source: string): RerankScores {
	return new Map(parseRerankScoreRows(text, source).map((row) => [scoreKey(row.queryId, row.chunk), row.score]));
}

export type PoolList = "semantic" | "fused";

function listOf(query: RerankPool["queries"][number], list: PoolList): string[] {
	if (list === "semantic") return query.semantic.slice(0, RERANK_POOL_DEPTH);
	return fuseLegs(query.semantic, query.keyword);
}

interface RunIdentity {
	readonly source: string;
	readonly engine: string;
	readonly retriever: RetrieverName;
}

function runFrom(pool: RerankPool, queries: readonly EvalQuery[], identity: RunIdentity, rank: (query: RerankPool["queries"][number]) => string[]): PairedRun {
	const splits = new Map(queries.map((query) => [query.id, query.split]));
	return {
		...identity,
		corpusDigest: pool.corpusManifestDigest,
		queryDigest: pool.queriesDigest,
		labelDigest: null,
		queries: pool.queries.map((query) => {
			const split = splits.get(query.id);
			if (split === undefined) throw new SelectionError("INVALID_ARGUMENTS", `${identity.source}: ${query.id} is not in the query set`);
			return {id: query.id, split, ranking: rank(query)};
		}),
	};
}

/** The pool's semantic first stage or its fused list, as a paired run. */
export function poolListRun(pool: RerankPool, queries: readonly EvalQuery[], list: PoolList, source: string): PairedRun {
	const engine = list === "semantic" ? pool.semantic.engine : `${pool.semantic.engine}+${pool.keyword.engine}`;
	return runFrom(pool, queries, {source, engine, retriever: list}, (query) => listOf(query, list));
}

/** A reranker's order over the union pool, each document scored by the best of its pooled chunks. */
export function rerankedRun(pool: RerankPool, queries: readonly EvalQuery[], reranker: string, scores: RerankScores, source: string): PairedRun {
	return runFrom(pool, queries, {source, engine: `${reranker} over ${pool.semantic.engine}+${pool.keyword.engine}`, retriever: "fused"}, (query) =>
		rankByBestChunk(query.documents, (chunk) => scores.get(scoreKey(query.id, chunk.name))).map((entry) => entry.doc),
	);
}

const pairedRunSchema = z.strictObject({
	source: z.string().min(1),
	engine: z.string().min(1),
	retriever: z.enum(RETRIEVERS),
	corpusDigest: z.string().min(1),
	queryDigest: z.string().min(1),
	labelDigest: z.string().nullable(),
	queries: z.array(z.strictObject({id: z.string().min(1), split: z.enum(SPLITS), ranking: z.array(z.string())})).min(1),
});

/** A paired run written by `fused-run`, read back for judging and scoring. */
export function parsePairedRunFile(text: string, source: string): PairedRun {
	const parsed = pairedRunSchema.safeParse(JSON.parse(text));
	if (!parsed.success) throw new SelectionError("INVALID_ARGUMENTS", `${source}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
	return parsed.data;
}

/** D3's fused list for one query: both legs cut at depth 100, then RRF k 60 at equal weight. */
export function fuseLegs(semantic: readonly string[], keyword: readonly string[]): string[] {
	return rrfFuse([semantic.slice(0, RERANK_POOL_DEPTH), keyword.slice(0, RERANK_POOL_DEPTH)], FUSED_RRF_K);
}
