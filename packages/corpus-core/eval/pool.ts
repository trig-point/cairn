/*
 * The judging pool (design D1): for each query, the union of the top 20 of each candidate source's
 * saved ranking. Every source must come from a run over the same corpus and the same queries, or
 * the pool would mix candidates the judges cannot be asked about together.
 */
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {z} from "zod";

import {RETRIEVERS, type RetrieverName} from "./engines.ts";
import {EvalError} from "./errors.ts";
import {byCodeUnits, SPLITS, type Split} from "./inputs.ts";
import type {RunReport} from "./report.ts";

/** D1: "the pool depth (top 20 per source) is stated in the results file". */
export const POOL_DEPTH = 20;
export const POOL_SCHEMA_VERSION = 1;

export interface PoolSource {
	/** A stable name for the source, used as the key of each pair's ranks. */
	readonly name: string;
	readonly retriever: RetrieverName;
	readonly report: RunReport;
	readonly reportPath: string;
}

export interface PoolPair {
	readonly queryId: string;
	readonly query: string;
	readonly split: Split;
	readonly doc: string;
	/** The 1-based rank in each source that returned the document within the depth; absent sources did not. */
	readonly ranks: Readonly<Record<string, number>>;
	/** The best rank across sources, which the overlap draw stratifies by. */
	readonly poolRank: number;
}

export interface Pool {
	readonly schemaVersion: typeof POOL_SCHEMA_VERSION;
	readonly depth: number;
	readonly corpusManifestDigest: string;
	readonly queriesDigest: string;
	readonly sources: readonly {readonly name: string; readonly engine: string; readonly retriever: RetrieverName; readonly report: string; readonly createdAt: string}[];
	/** Set on an overlap drawn from a pool: the seed and strata that reproduce the draw. */
	readonly overlap?: {readonly seed: string; readonly strata: readonly OverlapStratum[]};
	readonly pairs: readonly PoolPair[];
}

function assertSameInputs(sources: readonly PoolSource[]): void {
	const [first, ...rest] = sources;
	for (const source of rest) {
		if (source.report.pins.corpus.manifestDigest !== first.report.pins.corpus.manifestDigest) {
			throw new EvalError("POOL_INPUT_MISMATCH", `${source.reportPath} ranked corpus ${source.report.pins.corpus.manifestDigest}; ${first.reportPath} ranked ${first.report.pins.corpus.manifestDigest}`);
		}
		if (source.report.pins.queries.digest !== first.report.pins.queries.digest) {
			throw new EvalError("POOL_INPUT_MISMATCH", `${source.reportPath} ran queries ${source.report.pins.queries.digest}; ${first.reportPath} ran ${first.report.pins.queries.digest}`);
		}
	}
}

export function buildPool(sources: readonly PoolSource[], depth: number = POOL_DEPTH): Pool {
	if (sources.length === 0) throw new EvalError("INVALID_ARGUMENTS", "a pool needs at least one source");
	if (new Set(sources.map((source) => source.name)).size !== sources.length) throw new EvalError("INVALID_ARGUMENTS", "pool source names repeat");
	assertSameInputs(sources);
	const pairs: PoolPair[] = [];
	for (const query of sources[0].report.queries) {
		const ranksByDoc = new Map<string, Record<string, number>>();
		for (const source of sources) {
			const record = source.report.queries.find((candidate) => candidate.id === query.id);
			const ranking = record?.rankings[source.retriever];
			if (ranking === undefined) throw new EvalError("POOL_INPUT_MISMATCH", `${source.reportPath} has no ${source.retriever} ranking for ${query.id}`);
			ranking.slice(0, depth).forEach((doc, index) => {
				const ranks = ranksByDoc.get(doc) ?? {};
				ranks[source.name] = index + 1;
				ranksByDoc.set(doc, ranks);
			});
		}
		for (const [doc, ranks] of ranksByDoc) {
			pairs.push({queryId: query.id, query: query.query, split: query.split, doc, ranks, poolRank: Math.min(...Object.values(ranks))});
		}
	}
	pairs.sort((left, right) => byCodeUnits(left.queryId, right.queryId) || left.poolRank - right.poolRank || byCodeUnits(left.doc, right.doc));
	return {
		schemaVersion: POOL_SCHEMA_VERSION,
		depth,
		corpusManifestDigest: sources[0].report.pins.corpus.manifestDigest,
		queriesDigest: sources[0].report.pins.queries.digest,
		sources: sources.map((source) => ({
			name: source.name,
			engine: source.report.engine.name,
			retriever: source.retriever,
			report: source.reportPath,
			createdAt: source.report.createdAt,
		})),
		pairs,
	};
}

export interface PoolCounts {
	readonly pairs: number;
	readonly queries: number;
	readonly meanPairsPerQuery: number;
	readonly bySplit: Readonly<Record<string, {readonly pairs: number; readonly queries: number}>>;
	readonly bySourceOnly: Readonly<Record<string, number>>;
	readonly inEverySource: number;
	readonly distinctDocuments: number;
	/** Every pair sends its whole document to every judge, so this is the text each seat reads once over the pool. */
	readonly documentCharacters: number;
}

export function countPool(pool: Pool, documentLength: (doc: string) => number): PoolCounts {
	const queries = new Set(pool.pairs.map((pair) => pair.queryId));
	const bySplit = Object.fromEntries(
		SPLITS.map((split) => {
			const members = pool.pairs.filter((pair) => pair.split === split);
			return [split, {pairs: members.length, queries: new Set(members.map((pair) => pair.queryId)).size}];
		}),
	);
	const bySourceOnly = Object.fromEntries(
		pool.sources.map((source) => [source.name, pool.pairs.filter((pair) => Object.keys(pair.ranks).length === 1 && pair.ranks[source.name] !== undefined).length]),
	);
	return {
		pairs: pool.pairs.length,
		queries: queries.size,
		meanPairsPerQuery: queries.size === 0 ? 0 : pool.pairs.length / queries.size,
		bySplit,
		bySourceOnly,
		inEverySource: pool.pairs.filter((pair) => Object.keys(pair.ranks).length === pool.sources.length).length,
		distinctDocuments: new Set(pool.pairs.map((pair) => pair.doc)).size,
		documentCharacters: pool.pairs.reduce((total, pair) => total + documentLength(pair.doc), 0),
	};
}

/** Where `seed` orders a pair; a seeded hash, so the draw is reproducible from the seed alone. */
function drawKey(seed: string, pair: PoolPair): string {
	return createHash("sha256").update(`${seed}\u0000${pair.queryId}\u0000${pair.doc}`).digest("hex");
}

export interface OverlapStratum {
	readonly name: string;
	/** Inclusive pool-rank bounds. */
	readonly minRank: number;
	readonly maxRank: number;
	readonly size: number;
}

/** Equal thirds by best pool rank, so the overlap is not mostly the zeros of the pool's tail. */
export const OVERLAP_STRATA: readonly OverlapStratum[] = [
	{name: "rank-1-3", minRank: 1, maxRank: 3, size: 40},
	{name: "rank-4-10", minRank: 4, maxRank: 10, size: 40},
	{name: "rank-11-20", minRank: 11, maxRank: 20, size: 40},
];

/** Within each stratum, the pairs with the smallest seeded hash; refuses a stratum too small to fill. */
export function drawOverlap(pool: Pool, seed: string, strata: readonly OverlapStratum[] = OVERLAP_STRATA): Pool {
	const drawn: PoolPair[] = [];
	for (const stratum of strata) {
		const members = pool.pairs.filter((pair) => pair.poolRank >= stratum.minRank && pair.poolRank <= stratum.maxRank);
		if (members.length < stratum.size) {
			throw new EvalError("INVALID_ARGUMENTS", `stratum ${stratum.name} has ${members.length} pairs; the overlap needs ${stratum.size}`);
		}
		const keyed = members.map((pair) => ({pair, key: drawKey(seed, pair)}));
		keyed.sort((left, right) => byCodeUnits(left.key, right.key));
		drawn.push(...keyed.slice(0, stratum.size).map((entry) => entry.pair));
	}
	drawn.sort((left, right) => byCodeUnits(left.queryId, right.queryId) || left.poolRank - right.poolRank || byCodeUnits(left.doc, right.doc));
	return {...pool, overlap: {seed, strata}, pairs: drawn};
}

const poolSchema = z.strictObject({
	schemaVersion: z.literal(POOL_SCHEMA_VERSION),
	depth: z.number().int().positive(),
	corpusManifestDigest: z.string(),
	queriesDigest: z.string(),
	sources: z.array(z.strictObject({name: z.string(), engine: z.string(), retriever: z.enum(RETRIEVERS), report: z.string(), createdAt: z.string()})).min(1),
	overlap: z.strictObject({seed: z.string(), strata: z.array(z.strictObject({name: z.string(), minRank: z.number(), maxRank: z.number(), size: z.number()}))}).optional(),
	pairs: z
		.array(
			z.strictObject({
				queryId: z.string(),
				query: z.string(),
				split: z.enum(SPLITS),
				doc: z.string(),
				ranks: z.record(z.string(), z.number().int().positive()),
				poolRank: z.number().int().positive(),
			}),
		)
		.min(1),
});

export async function loadPool(path: string): Promise<Pool> {
	let value: unknown;
	try {
		value = JSON.parse(await readFile(path, "utf8"));
	} catch (error) {
		throw new EvalError("INVALID_POOL_FILE", `${path}: ${(error as Error).message}`);
	}
	const parsed = poolSchema.safeParse(value);
	if (!parsed.success) throw new EvalError("INVALID_POOL_FILE", `${path}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
	const seen = new Set<string>();
	for (const pair of parsed.data.pairs) {
		const key = JSON.stringify([pair.queryId, pair.doc]);
		if (seen.has(key)) throw new EvalError("INVALID_POOL_FILE", `${path}: ${pair.queryId} pools ${pair.doc} twice`);
		seen.add(key);
	}
	return parsed.data;
}
