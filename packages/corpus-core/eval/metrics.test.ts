import {describe, expect, it} from "vitest";

import type {Grade} from "./inputs.ts";
import {cappedRecallAt, ndcgAt, recallAt, reciprocalRank, scoreQuery, summarize, type QueryScore} from "./metrics.ts";

function judged(entries: Record<string, Grade>): Map<string, Grade> {
	return new Map(Object.entries(entries));
}

function names(prefix: string, count: number): string[] {
	const out: string[] = [];
	for (let index = 0; index < count; index++) out.push(`${prefix}-${index}`);
	return out;
}

// a=2, b=1, d=1 relevant; c judged irrelevant; x unjudged.
const MIXED = judged({a: 2, b: 1, c: 0, d: 1});
const MIXED_RANKING = ["x", "a", "c", "b"];

describe("each metric against hand-computed values", () => {
	it("nDCG@10 uses exponential gain and a log2(rank + 1) discount", () => {
		// DCG = 3/log2(3) + 1/log2(5) = 2.3234658; IDCG = 3 + 1/log2(3) + 1/log2(4) = 4.1309298.
		expect(ndcgAt(MIXED_RANKING, MIXED, 10)).toBeCloseTo(0.5624559, 6);
	});

	it("capped recall@10 divides the two found by min(10, 3 relevant)", () => {
		expect(cappedRecallAt(MIXED_RANKING, MIXED, 10)).toBeCloseTo(2 / 3, 10);
	});

	it("MRR is the reciprocal of the first relevant rank, skipping unjudged and grade-0 documents", () => {
		expect(reciprocalRank(MIXED_RANKING, MIXED)).toBe(0.5);
		expect(reciprocalRank(["c", "x", "d"], MIXED)).toBeCloseTo(1 / 3, 10);
	});

	it("recall@50 divides found by every relevant document", () => {
		expect(recallAt(MIXED_RANKING, MIXED, 50)).toBeCloseTo(2 / 3, 10);
	});

	it("a grade-2 document ranked first against two grade-2 documents scores 3 / (3 + 3/log2(3))", () => {
		expect(ndcgAt(["a", "x"], judged({a: 2, b: 2}), 10)).toBeCloseTo(0.6131472, 6);
	});

	it("a perfect ranking scores 1 on every metric", () => {
		const score = scoreQuery(["a", "b", "d"], MIXED);
		expect(score).toStrictEqual({status: "scored", unjudgedInTop10: 0, ndcg10: 1, cappedRecall10: 1, mrr: 1, recall50: 1});
	});

	it("a ranking with no relevant document scores 0, not null", () => {
		expect(scoreQuery(["x", "c"], MIXED)).toStrictEqual({status: "scored", unjudgedInTop10: 1, ndcg10: 0, cappedRecall10: 0, mrr: 0, recall50: 0});
		expect(scoreQuery([], MIXED)).toMatchObject({status: "scored", ndcg10: 0, cappedRecall10: 0, mrr: 0, recall50: 0});
	});

	it("only the top 10 count for nDCG and capped recall; recall@50 sees the rest", () => {
		const ranking = [...names("filler", 10), "a"];
		expect(ndcgAt(ranking, MIXED, 10)).toBe(0);
		expect(cappedRecallAt(ranking, MIXED, 10)).toBe(0);
		expect(recallAt(ranking, MIXED, 50)).toBeCloseTo(1 / 3, 10);
		expect(reciprocalRank(ranking, MIXED)).toBeCloseTo(1 / 11, 10);
	});
});

describe("a query with more relevant documents than slots", () => {
	const relevant = names("rel", 12);
	const judgments = judged(Object.fromEntries(relevant.map((doc) => [doc, 1])));

	it("scores capped recall@10 of 1 when the top 10 are all relevant, while recall@50 stays below 1", () => {
		const ranking = relevant.slice(0, 10);
		expect(cappedRecallAt(ranking, judgments, 10)).toBe(1);
		expect(ndcgAt(ranking, judgments, 10)).toBeCloseTo(1, 10);
		expect(recallAt(ranking, judgments, 50)).toBeCloseTo(10 / 12, 10);
	});

	it("divides five found by 10, not by 12", () => {
		const ranking = [...relevant.slice(0, 5), ...names("miss", 5)];
		expect(cappedRecallAt(ranking, judgments, 10)).toBe(0.5);
	});
});

describe("a query with no judged documents", () => {
	it("is unjudged, never scored as zero", () => {
		expect(scoreQuery(["a", "b"], undefined)).toStrictEqual({status: "unjudged", unjudgedInTop10: 2});
		expect(scoreQuery(["a"], new Map())).toStrictEqual({status: "unjudged", unjudgedInTop10: 1});
	});

	it("returns null from every metric when nothing is relevant", () => {
		const nothing = judged({a: 0});
		expect(ndcgAt(["a"], nothing, 10)).toBeNull();
		expect(cappedRecallAt(["a"], nothing, 10)).toBeNull();
		expect(recallAt(["a"], nothing, 50)).toBeNull();
		expect(reciprocalRank(["a"], nothing)).toBeNull();
		expect(scoreQuery(["a", "b"], nothing)).toStrictEqual({status: "no-relevant", unjudgedInTop10: 1});
	});

	it("is left out of the means and counted on its own", () => {
		const scores: QueryScore[] = [
			scoreQuery(["a", "b", "d"], MIXED),
			scoreQuery(["x", "c"], MIXED),
			scoreQuery(["a"], undefined),
			scoreQuery(["a"], judged({a: 0})),
		];
		const summary = summarize(scores);
		expect(summary).toMatchObject({queries: 4, scored: 2, unjudged: 1, noRelevant: 1});
		expect(summary.means).toStrictEqual({ndcg10: 0.5, cappedRecall10: 0.5, mrr: 0.5, recall50: 0.5});
	});

});
