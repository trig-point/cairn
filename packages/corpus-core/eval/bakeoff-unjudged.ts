/*
 * Additive judging for the bake-off (design D1, task 2.2): every configuration's top 10 per query
 * is checked against the labels, and each unlabeled (query, document) pair goes into a pool the
 * task 1.4 runner grades blind. A pair that already has a label is never pooled, and the labels the
 * run produces are refused if any of them repeats an existing pair, so no label is ever regraded.
 */
import {BakeoffError} from "./bakeoff-errors.ts";
import {byCodeUnits, type EvalQuery, type LabelRow} from "./inputs.ts";
import {POOL_SCHEMA_VERSION, type Pool, type PoolPair} from "./pool.ts";

export const UNJUDGED_DEPTH = 10;

/** Task 1.4's tie-break rate: 1,169 of 8,622 pairs went to the third judge. */
export const TIEBREAK_RATE = 0.136;
/** Muse cost per tie-break pair, from task 1.4's billed tokens. */
export const MUSE_COST_PER_PAIR_USD = 0.0161;
export const MUSE_SPEND_CAP_USD = 10;

export interface RankedSource {
	/** The configuration name; it keys each pair's ranks. */
	readonly name: string;
	/** Query id to the configuration's ranking for it. */
	readonly rankings: ReadonlyMap<string, readonly string[]>;
}

export interface UnjudgedInputs {
	readonly queries: readonly EvalQuery[];
	readonly sources: readonly RankedSource[];
	readonly labels: readonly LabelRow[];
	readonly corpusManifestDigest: string;
	readonly queriesDigest: string;
	/** What each source's rankings came from, recorded in the pool for provenance. */
	readonly reportFor: (source: string) => string;
	readonly createdAt: string;
}

function pairKey(queryId: string, doc: string): string {
	return JSON.stringify([queryId, doc]);
}

/** Null when every configuration's top 10 is already labeled. */
export function collectUnjudged(inputs: UnjudgedInputs): Pool | null {
	const labeled = new Set(inputs.labels.map((label) => pairKey(label.queryId, label.doc)));
	const pairs: PoolPair[] = [];
	for (const query of inputs.queries) {
		const ranksByDoc = new Map<string, Record<string, number>>();
		for (const source of inputs.sources) {
			const ranking = source.rankings.get(query.id);
			if (ranking === undefined) throw new BakeoffError("INVALID_ARGUMENTS", `${source.name} has no ranking for ${query.id}`);
			ranking.slice(0, UNJUDGED_DEPTH).forEach((doc, index) => {
				if (labeled.has(pairKey(query.id, doc))) return;
				const ranks = ranksByDoc.get(doc) ?? {};
				ranks[source.name] = index + 1;
				ranksByDoc.set(doc, ranks);
			});
		}
		for (const [doc, ranks] of ranksByDoc) {
			pairs.push({queryId: query.id, query: query.query, split: query.split, doc, ranks, poolRank: Math.min(...Object.values(ranks))});
		}
	}
	if (pairs.length === 0) return null;
	pairs.sort((left, right) => byCodeUnits(left.queryId, right.queryId) || left.poolRank - right.poolRank || byCodeUnits(left.doc, right.doc));
	return {
		schemaVersion: POOL_SCHEMA_VERSION,
		depth: UNJUDGED_DEPTH,
		corpusManifestDigest: inputs.corpusManifestDigest,
		queriesDigest: inputs.queriesDigest,
		sources: inputs.sources.map((source) => ({name: source.name, engine: source.name, retriever: "semantic", report: inputs.reportFor(source.name), createdAt: inputs.createdAt})),
		pairs,
	};
}

export interface SpendProjection {
	readonly pairs: number;
	readonly expectedTiebreaks: number;
	readonly projectedUsd: number;
	readonly capUsd: number;
	readonly withinCap: boolean;
}

export function projectMuseSpend(pairs: number, capUsd: number = MUSE_SPEND_CAP_USD): SpendProjection {
	const expectedTiebreaks = pairs * TIEBREAK_RATE;
	const projectedUsd = expectedTiebreaks * MUSE_COST_PER_PAIR_USD;
	return {pairs, expectedTiebreaks, projectedUsd, capUsd, withinCap: projectedUsd <= capUsd};
}

/** The `--cap-usd` value; a non-finite or negative cap would let every projection through or none. */
export function parseCapUsd(text: string): number {
	const cap = Number(text);
	if (!Number.isFinite(cap) || cap < 0) throw new BakeoffError("INVALID_ARGUMENTS", `--cap-usd must be a finite, non-negative number of dollars, not "${text}"`);
	return cap;
}

/** Refuses judging when the projected tie-break spend is over the cap; the operator decides. */
export function assertSpendWithinCap(projection: SpendProjection): void {
	if (!projection.withinCap) {
		throw new BakeoffError("SPEND_OVER_CAP", `${projection.pairs} new pairs project ${projection.expectedTiebreaks.toFixed(0)} tie-breaks at $${projection.projectedUsd.toFixed(2)}, over the $${projection.capUsd} cap`);
	}
}

/** Labels are additive: a new row for a pair that already has a label is a regrade, and is refused. */
export function assertAdditive(existing: readonly LabelRow[], added: readonly LabelRow[]): void {
	const labeled = new Set(existing.map((label) => pairKey(label.queryId, label.doc)));
	const regraded = added.filter((label) => labeled.has(pairKey(label.queryId, label.doc)));
	if (regraded.length > 0) {
		throw new BakeoffError("LABEL_REGRADED", `${regraded.length} new labels repeat an existing pair, first ${regraded[0].queryId} ${regraded[0].doc}`);
	}
}
