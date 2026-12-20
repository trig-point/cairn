/*
 * Agreement with a small model: each metric against a brute-force reference written another way.
 * The reference finds the ideal DCG by trying every ordering of the judged documents instead of
 * sorting by grade, and counts recall and reciprocal rank by position lookup instead of filtering.
 */
import fc from "fast-check";
import {describe, expect, it} from "vitest";

import type {Grade} from "./inputs.ts";
import {cappedRecallAt, ndcgAt, recallAt, reciprocalRank} from "./metrics.ts";

const UNIVERSE = ["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9", "d10", "d11", "d12", "d13"];

function permutations<Item>(items: readonly Item[]): Item[][] {
	if (items.length <= 1) return [[...items]];
	return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
}

function referenceDcg(ranking: readonly string[], judgments: ReadonlyMap<string, Grade>, depth: number): number {
	let total = 0;
	for (let position = 1; position <= Math.min(depth, ranking.length); position++) {
		const grade = judgments.get(ranking[position - 1]) ?? 0;
		total += (Math.pow(2, grade) - 1) / Math.log2(position + 1);
	}
	return total;
}

function referenceNdcg(ranking: readonly string[], judgments: ReadonlyMap<string, Grade>, depth: number): number | null {
	const ideal = Math.max(...permutations([...judgments.keys()]).map((ordering) => referenceDcg(ordering, judgments, depth)));
	return ideal === 0 ? null : referenceDcg(ranking, judgments, depth) / ideal;
}

function relevantDocs(judgments: ReadonlyMap<string, Grade>): string[] {
	return [...judgments.entries()].filter(([, grade]) => grade >= 1).map(([doc]) => doc);
}

function referenceFound(ranking: readonly string[], judgments: ReadonlyMap<string, Grade>, depth: number): number {
	return relevantDocs(judgments).filter((doc) => {
		const position = ranking.indexOf(doc);
		return position >= 0 && position < depth;
	}).length;
}

function referenceReciprocalRank(ranking: readonly string[], judgments: ReadonlyMap<string, Grade>): number | null {
	const relevant = relevantDocs(judgments);
	if (relevant.length === 0) return null;
	const positions = relevant.map((doc) => ranking.indexOf(doc)).filter((position) => position >= 0);
	return positions.length === 0 ? 0 : 1 / (Math.min(...positions) + 1);
}

const gradeArbitrary = fc.constantFrom<Grade>(0, 1, 2);

// Limiting cases to six judged documents keeps the brute-force ideal at 720 orderings.
const smallCase = fc.record({
	ranking: fc.shuffledSubarray(UNIVERSE, {minLength: 0, maxLength: UNIVERSE.length}),
	judged: fc.uniqueArray(fc.tuple(fc.constantFrom(...UNIVERSE), gradeArbitrary), {maxLength: 6, selector: ([doc]) => doc}),
});

// Over 60 documents with at least 11 judged, so most cases have more relevant documents than slots.
const wideDoc = fc.integer({min: 0, max: 60}).map((index) => `doc-${index}`);
const wideCase = fc.record({
	ranking: fc.uniqueArray(wideDoc, {minLength: 10, maxLength: 50}),
	judged: fc.uniqueArray(fc.tuple(wideDoc, gradeArbitrary), {minLength: 11, maxLength: 40, selector: ([doc]) => doc}),
});

describe("the metrics agree with a brute-force reference", () => {
	it("on nDCG@10, capped recall@10, MRR and recall@50 over random rankings and label sets", () => {
		fc.assert(
			fc.property(smallCase, ({ranking, judged}) => {
				const judgments = new Map(judged);
				const relevant = relevantDocs(judgments).length;
				const ndcg = ndcgAt(ranking, judgments, 10);
				const expectedNdcg = referenceNdcg(ranking, judgments, 10);
				if (expectedNdcg === null) expect(ndcg).toBeNull();
				else expect(ndcg).toBeCloseTo(expectedNdcg, 9);
				expect(cappedRecallAt(ranking, judgments, 10)).toBe(relevant === 0 ? null : referenceFound(ranking, judgments, 10) / Math.min(10, relevant));
				expect(recallAt(ranking, judgments, 50)).toBe(relevant === 0 ? null : referenceFound(ranking, judgments, 50) / relevant);
				expect(reciprocalRank(ranking, judgments)).toBe(referenceReciprocalRank(ranking, judgments));
			}),
			{numRuns: 300},
		);
	});

	it("keeps nDCG@10 within [0, 1]", () => {
		fc.assert(
			fc.property(wideCase, ({ranking, judged}) => {
				const ndcg = ndcgAt(ranking, new Map(judged), 10);
				if (ndcg === null) return;
				expect(ndcg).toBeGreaterThanOrEqual(0);
				expect(ndcg).toBeLessThanOrEqual(1 + 1e-12);
			}),
			{numRuns: 300},
		);
	});

	it("divides capped recall@10 by min(10, relevant), so it stays within [0, 1] past ten relevant documents", () => {
		fc.assert(
			fc.property(wideCase, ({ranking, judged}) => {
				const judgments = new Map(judged);
				const relevant = relevantDocs(judgments).length;
				const capped = cappedRecallAt(ranking, judgments, 10);
				if (relevant === 0) {
					expect(capped).toBeNull();
					return;
				}
				expect(capped).toBe(referenceFound(ranking, judgments, 10) / Math.min(10, relevant));
				expect(capped).toBeGreaterThanOrEqual(0);
				expect(capped).toBeLessThanOrEqual(1);
			}),
			{numRuns: 300},
		);
	});
});
