/*
 * The four D1 retrieval metrics over one ranking and one query's graded judgments, and their
 * per-slice means. A ranking is a list of unique corpus-relative paths, best first. A document is
 * relevant at grade 1 or 2; an unjudged document counts as grade 0. Gains are exponential
 * (2^grade - 1), so a grade-2 document is worth three grade-1 documents.
 */
import type {Grade} from "./inputs.ts";

export type Judgments = ReadonlyMap<string, Grade>;

export const NDCG_DEPTH = 10;
export const RECALL_DEPTH = 10;
export const DEEP_RECALL_DEPTH = 50;

function gain(grade: Grade): number {
	return 2 ** grade - 1;
}

function discount(rank: number): number {
	return Math.log2(rank + 1);
}

function relevantCount(judgments: Judgments): number {
	let count = 0;
	for (const grade of judgments.values()) if (grade > 0) count++;
	return count;
}

function foundAt(ranking: readonly string[], judgments: Judgments, depth: number): number {
	return ranking.slice(0, depth).filter((doc) => (judgments.get(doc) ?? 0) > 0).length;
}

/** Null when nothing is relevant: there is no ideal ranking to normalize against. */
export function ndcgAt(ranking: readonly string[], judgments: Judgments, depth: number): number | null {
	const ideal = [...judgments.values()]
		.filter((grade) => grade > 0)
		.sort((left, right) => right - left)
		.slice(0, depth)
		.reduce<number>((sum, grade, index) => sum + gain(grade) / discount(index + 1), 0);
	if (ideal === 0) return null;
	const actual = ranking
		.slice(0, depth)
		.reduce((sum, doc, index) => sum + gain(judgments.get(doc) ?? 0) / discount(index + 1), 0);
	return actual / ideal;
}

/** Found in the top `depth`, divided by min(depth, relevant), so a query with more relevant documents than slots can still score 1. */
export function cappedRecallAt(ranking: readonly string[], judgments: Judgments, depth: number): number | null {
	const relevant = relevantCount(judgments);
	if (relevant === 0) return null;
	return foundAt(ranking, judgments, depth) / Math.min(depth, relevant);
}

export function recallAt(ranking: readonly string[], judgments: Judgments, depth: number): number | null {
	const relevant = relevantCount(judgments);
	if (relevant === 0) return null;
	return foundAt(ranking, judgments, depth) / relevant;
}

/** Over the whole saved ranking; zero when no relevant document appears in it. */
export function reciprocalRank(ranking: readonly string[], judgments: Judgments): number | null {
	if (relevantCount(judgments) === 0) return null;
	const position = ranking.findIndex((doc) => (judgments.get(doc) ?? 0) > 0);
	return position < 0 ? 0 : 1 / (position + 1);
}

export interface MetricValues {
	readonly ndcg10: number;
	readonly cappedRecall10: number;
	readonly mrr: number;
	readonly recall50: number;
}

/**
 * `unjudged`: no label row names this query, so it cannot be scored. `no-relevant`: judged, but
 * every grade is 0. Neither is ever folded into a mean as a zero.
 */
export type QueryScore =
	| {readonly status: "unjudged"; readonly unjudgedInTop10: number}
	| {readonly status: "no-relevant"; readonly unjudgedInTop10: number}
	| ({readonly status: "scored"; readonly unjudgedInTop10: number} & MetricValues);

export function scoreQuery(ranking: readonly string[], judgments: Judgments | undefined): QueryScore {
	const top = ranking.slice(0, NDCG_DEPTH);
	if (judgments === undefined || judgments.size === 0) return {status: "unjudged", unjudgedInTop10: top.length};
	const unjudgedInTop10 = top.filter((doc) => !judgments.has(doc)).length;
	const ndcg10 = ndcgAt(ranking, judgments, NDCG_DEPTH);
	const cappedRecall10 = cappedRecallAt(ranking, judgments, RECALL_DEPTH);
	const mrr = reciprocalRank(ranking, judgments);
	const recall50 = recallAt(ranking, judgments, DEEP_RECALL_DEPTH);
	if (ndcg10 === null || cappedRecall10 === null || mrr === null || recall50 === null) {
		return {status: "no-relevant", unjudgedInTop10};
	}
	return {status: "scored", unjudgedInTop10, ndcg10, cappedRecall10, mrr, recall50};
}

export interface SliceSummary {
	readonly queries: number;
	readonly scored: number;
	readonly unjudged: number;
	readonly noRelevant: number;
	readonly unjudgedInTop10: number;
	/** Null when no query in the slice could be scored. */
	readonly means: MetricValues | null;
}

export function summarize(scores: readonly QueryScore[]): SliceSummary {
	const scored = scores.filter((score): score is Extract<QueryScore, {status: "scored"}> => score.status === "scored");
	const mean = (pick: (score: MetricValues) => number): number =>
		scored.reduce((sum, score) => sum + pick(score), 0) / scored.length;
	return {
		queries: scores.length,
		scored: scored.length,
		unjudged: scores.filter((score) => score.status === "unjudged").length,
		noRelevant: scores.filter((score) => score.status === "no-relevant").length,
		unjudgedInTop10: scores.reduce((sum, score) => sum + score.unjudgedInTop10, 0),
		means:
			scored.length === 0
				? null
				: {
						ndcg10: mean((score) => score.ndcg10),
						cappedRecall10: mean((score) => score.cappedRecall10),
						mrr: mean((score) => score.mrr),
						recall50: mean((score) => score.recall50),
					},
	};
}
