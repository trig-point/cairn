import {describe, expect, it} from "vitest";

import {challengerWins, comparePaired, pairedRunFromReport, type PairedComparison, type PairedRun} from "./compare-paired.ts";
import {labelDigest, type LabelRow} from "./inputs.ts";
import {SelectionError} from "./selection-errors.ts";

const LABELS: readonly LabelRow[] = [
	{queryId: "q1", doc: "a.md", grade: 2},
	{queryId: "q1", doc: "b.md", grade: 0},
	{queryId: "q2", doc: "c.md", grade: 1},
	{queryId: "q2", doc: "d.md", grade: 0},
	{queryId: "q3", doc: "e.md", grade: 1},
	{queryId: "q3", doc: "f.md", grade: 1},
	{queryId: "q3", doc: "g.md", grade: 0},
];

function run(source: string, rows: readonly [string, readonly string[]][], overrides: Partial<PairedRun> = {}): PairedRun {
	return {
		source,
		engine: source,
		retriever: "semantic",
		corpusDigest: "sha256:corpus",
		queryDigest: "sha256:queries",
		labelDigest: labelDigest(LABELS),
		queries: rows.map(([id, ranking]) => ({id, split: "dev", ranking})),
		...overrides,
	};
}

const BASELINE = run("baseline", [
	["q1", ["b.md", "a.md"]],
	["q2", ["c.md"]],
	["q3", ["g.md"]],
]);
// The same three queries, listed in another order.
const CHALLENGER = run("challenger", [
	["q3", ["e.md", "f.md"]],
	["q1", ["a.md", "b.md"]],
	["q2", ["d.md"]],
]);

const OPTIONS = {resamples: 2_000, seed: 7};

function refusal(action: () => unknown): string {
	try {
		action();
	} catch (error) {
		if (error instanceof SelectionError) return error.code;
		throw error;
	}
	return "no refusal";
}

describe("comparePaired", () => {
	it("gives a gain of 0 with the interval [0, 0] for identical runs", () => {
		const comparison = comparePaired(BASELINE, {...BASELINE, source: "copy"}, LABELS, OPTIONS);
		expect(comparison.ndcg10.meanGain).toBe(0);
		expect(comparison.ndcg10.interval).toEqual([0, 0]);
		expect(comparison.cappedRecall10.meanGain).toBe(0);
		expect(comparison.cappedRecall10.interval).toEqual([0, 0]);
	});

	it("matches a hand-computed three-query case whose files list rows in different orders", () => {
		// Baseline nDCG@10: q1 = (3 / log2 3) / 3 = 0.6309297535714574, q2 = 1, q3 = 0; challenger: 1, 0, 1.
		// Gains: 0.3690702464285426, -1, +1; mean 0.1230234154761809. Capped recall gains: 0, -1, +1; mean 0.
		const comparison = comparePaired(BASELINE, CHALLENGER, LABELS, OPTIONS);
		expect(comparison.queries).toBe(3);
		expect(comparison.ndcg10.baselineMean).toBeCloseTo(0.5436432511904858, 12);
		expect(comparison.ndcg10.challengerMean).toBeCloseTo(2 / 3, 12);
		expect(comparison.ndcg10.meanGain).toBeCloseTo(0.1230234154761809, 12);
		expect(comparison.cappedRecall10.meanGain).toBeCloseTo(0, 12);
		// A resample mean of three gains drawn from {0.369, -1, +1} lies in [-1, 1].
		for (const bound of [...comparison.ndcg10.interval, ...comparison.cappedRecall10.interval]) {
			expect(bound).toBeGreaterThanOrEqual(-1);
			expect(bound).toBeLessThanOrEqual(1);
		}
		expect(comparison.ndcg10.interval[0]).toBeLessThan(0);
		expect(comparison.ndcg10.interval[1]).toBeGreaterThan(0);
	});

	it("gives the same interval for the same seed, and records the seed and percentile indices", () => {
		// Forty queries whose gains vary, so a resample drawn without the seed lands on another interval.
		const ids = Array.from({length: 40}, (_unused, index) => `w${index}`);
		const labels: LabelRow[] = ids.flatMap((id) => [
			{queryId: id, doc: "hit.md", grade: 2},
			{queryId: id, doc: "near.md", grade: 1},
			{queryId: id, doc: "miss.md", grade: 0},
		]);
		const rankings = [["hit.md", "near.md"], ["near.md", "hit.md"], ["miss.md", "near.md", "hit.md"], ["miss.md", "hit.md"]];
		const wide = (source: string, offset: number) => run(source, ids.map((id, index): [string, readonly string[]] => [id, rankings[(index * (offset + 1) + offset) % rankings.length]]), {labelDigest: labelDigest(labels)});
		const first = comparePaired(wide("a", 0), wide("b", 1), labels, OPTIONS);
		const again = comparePaired(wide("a", 0), wide("b", 1), labels, OPTIONS);
		expect(again.ndcg10.interval).toEqual(first.ndcg10.interval);
		expect(again.cappedRecall10.interval).toEqual(first.cappedRecall10.interval);
		expect(comparePaired(wide("a", 0), wide("b", 1), labels, {...OPTIONS, seed: 8}).ndcg10.interval).not.toEqual(first.ndcg10.interval);
		expect(first.seed).toBe(7);
		expect(first.percentile).toEqual({method: "sorted-resample-means", confidence: 0.95, lowerIndex: 50, upperIndex: 1_949});
	});

	it("refuses incomplete labels: an unjudged document in either run's top 10", () => {
		const unjudged = run("challenger", [
			["q1", ["a.md", "z.md"]],
			["q2", ["c.md"]],
			["q3", ["e.md"]],
		]);
		expect(refusal(() => comparePaired(BASELINE, unjudged, LABELS, OPTIONS))).toBe("UNJUDGED_IN_TOP10");
		expect(refusal(() => comparePaired(unjudged, BASELINE, LABELS, OPTIONS))).toBe("UNJUDGED_IN_TOP10");
	});

	it("refuses a missing query id", () => {
		const missing = run("challenger", [
			["q1", ["a.md"]],
			["q2", ["c.md"]],
		]);
		expect(refusal(() => comparePaired(BASELINE, missing, LABELS, OPTIONS))).toBe("QUERY_IDS_DIFFER");
	});

	it("refuses a different query id", () => {
		const different = run("challenger", [
			["q1", ["a.md"]],
			["q2", ["c.md"]],
			["q4", ["e.md"]],
		]);
		expect(refusal(() => comparePaired(BASELINE, different, LABELS, OPTIONS))).toBe("QUERY_IDS_DIFFER");
	});

	it("refuses a duplicate query id", () => {
		const duplicate = run("challenger", [
			["q1", ["a.md"]],
			["q1", ["a.md"]],
			["q2", ["c.md"]],
			["q3", ["e.md"]],
		]);
		expect(refusal(() => comparePaired(BASELINE, duplicate, LABELS, OPTIONS))).toBe("DUPLICATE_QUERY");
	});

	it("refuses a different corpus pin", () => {
		expect(refusal(() => comparePaired(BASELINE, {...CHALLENGER, corpusDigest: "sha256:other"}, LABELS, OPTIONS))).toBe("CORPUS_PIN_MISMATCH");
	});

	it("refuses a different query digest", () => {
		expect(refusal(() => comparePaired(BASELINE, {...CHALLENGER, queryDigest: "sha256:other"}, LABELS, OPTIONS))).toBe("QUERY_DIGEST_MISMATCH");
	});

	it("refuses more than one label digest", () => {
		expect(refusal(() => comparePaired(BASELINE, {...CHALLENGER, labelDigest: "sha256:older"}, LABELS, OPTIONS))).toBe("LABEL_DIGEST_MISMATCH");
		expect(refusal(() => comparePaired({...BASELINE, labelDigest: null}, CHALLENGER, LABELS, OPTIONS))).toBe("LABEL_DIGEST_MISMATCH");
		expect(refusal(() => comparePaired(BASELINE, CHALLENGER, LABELS.slice(1), OPTIONS))).toBe("LABEL_DIGEST_MISMATCH");
	});

});

function comparisonWith(ndcg: readonly [number, number], recall: readonly [number, number]): PairedComparison {
	const gain = (bounds: readonly [number, number]) => ({baselineMean: 0, challengerMean: 0, meanGain: 0, interval: bounds});
	return {...comparePaired(BASELINE, CHALLENGER, LABELS, {resamples: 1, seed: 1}), ndcg10: gain(ndcg), cappedRecall10: gain(recall)};
}

describe("challengerWins", () => {
	it("needs the nDCG@10 lower bound above zero", () => {
		expect(challengerWins(comparisonWith([0.01, 0.05], [0, 0.1]))).toBe(true);
		expect(challengerWins(comparisonWith([0, 0.05], [0, 0.1]))).toBe(false);
		expect(challengerWins(comparisonWith([-0.01, 0.05], [0, 0.1]))).toBe(false);
	});

	it("refuses only a resolved capped recall@10 loss: an interval wholly below zero", () => {
		expect(challengerWins(comparisonWith([0.01, 0.05], [-0.2, 0]))).toBe(true);
		expect(challengerWins(comparisonWith([0.01, 0.05], [-0.2, -0.001]))).toBe(false);
	});
});

describe("pairedRunFromReport", () => {
	const report = (retrievers: string[]) =>
		JSON.stringify({
			schemaVersion: 1,
			kind: "rescore",
			createdAt: "2026-10-08T00:00:00.000Z",
			engine: {name: "today", retrievers},
			pins: {corpus: {manifestDigest: "sha256:corpus"}, queries: {digest: "sha256:queries", allQueryIds: ["q1"]}, labels: {digest: "sha256:labels"}},
			queries: [{id: "q1", query: "a", split: "dev", tags: [], rankings: Object.fromEntries(retrievers.map((name) => [name, [`${name}.md`]]))}],
		});

	it("reads one retriever's rankings and the pins", () => {
		const paired = pairedRunFromReport(report(["keyword", "semantic", "fused"]), "today.json", "fused");
		expect(paired).toEqual({
			source: "today.json",
			engine: "today",
			retriever: "fused",
			corpusDigest: "sha256:corpus",
			queryDigest: "sha256:queries",
			labelDigest: "sha256:labels",
			queries: [{id: "q1", split: "dev", ranking: ["fused.md"]}],
		});
	});

});
