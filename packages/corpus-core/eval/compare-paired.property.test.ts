/*
 * Properties of the paired comparison over random dev runs with complete labels: the reported mean
 * gain is the mean of the per-query differences computed here directly, and swapping baseline and
 * challenger negates the gain and mirrors the interval.
 */
import fc from "fast-check";
import {describe, expect, it} from "vitest";

import {comparePaired, type PairedRun} from "./compare-paired.ts";
import {labelDigest, type Grade, type LabelRow} from "./inputs.ts";
import {cappedRecallAt, ndcgAt} from "./metrics.ts";

const DOCS = ["d0.md", "d1.md", "d2.md", "d3.md", "d4.md", "d5.md", "d6.md", "d7.md", "d8.md", "d9.md", "d10.md", "d11.md"];

const queryCase = fc.record({
	grades: fc.array(fc.constantFrom<Grade>(0, 1, 2), {minLength: DOCS.length, maxLength: DOCS.length}).filter((grades) => grades.some((grade) => grade > 0)),
	baseline: fc.shuffledSubarray(DOCS, {minLength: DOCS.length, maxLength: DOCS.length}),
	challenger: fc.shuffledSubarray(DOCS, {minLength: DOCS.length, maxLength: DOCS.length}),
});

const runCase = fc.record({queries: fc.array(queryCase, {minLength: 1, maxLength: 12}), seed: fc.integer({min: 0, max: 0xffffffff})});

function build(cases: readonly {grades: Grade[]; baseline: string[]; challenger: string[]}[]) {
	const labels: LabelRow[] = cases.flatMap((entry, index) => DOCS.map((doc, position) => ({queryId: `q${index}`, doc, grade: entry.grades[position]})));
	const runFor = (side: "baseline" | "challenger"): PairedRun => ({
		source: side,
		engine: side,
		retriever: "semantic",
		corpusDigest: "sha256:corpus",
		queryDigest: "sha256:queries",
		labelDigest: labelDigest(labels),
		queries: cases.map((entry, index) => ({id: `q${index}`, split: "dev", ranking: entry[side]})),
	});
	return {labels, baseline: runFor("baseline"), challenger: runFor("challenger")};
}

describe("comparePaired properties", () => {
	it("reports the mean of the per-query differences, and a swap negates the gain and mirrors the interval", () => {
		const violations: string[] = [];
		fc.assert(
			fc.property(runCase, ({queries, seed}) => {
				const {labels, baseline, challenger} = build(queries);
				const forward = comparePaired(baseline, challenger, labels, {resamples: 200, seed});
				const swapped = comparePaired(challenger, baseline, labels, {resamples: 200, seed});
				let ndcgTotal = 0;
				let recallTotal = 0;
				queries.forEach((entry) => {
					const judgments = new Map(DOCS.map((doc, position) => [doc, entry.grades[position]]));
					ndcgTotal += (ndcgAt(entry.challenger, judgments, 10) ?? Number.NaN) - (ndcgAt(entry.baseline, judgments, 10) ?? Number.NaN);
					recallTotal += (cappedRecallAt(entry.challenger, judgments, 10) ?? Number.NaN) - (cappedRecallAt(entry.baseline, judgments, 10) ?? Number.NaN);
				});
				const label = JSON.stringify({queries: queries.length, seed});
				if (Math.abs(forward.ndcg10.meanGain - ndcgTotal / queries.length) > 1e-12) violations.push(`nDCG mean ${label}`);
				if (Math.abs(forward.cappedRecall10.meanGain - recallTotal / queries.length) > 1e-12) violations.push(`recall mean ${label}`);
				for (const metric of ["ndcg10", "cappedRecall10"] as const) {
					if (Math.abs(swapped[metric].meanGain + forward[metric].meanGain) > 1e-12) violations.push(`${metric} swap gain ${label}`);
					if (Math.abs(swapped[metric].interval[0] + forward[metric].interval[1]) > 1e-12) violations.push(`${metric} swap lower ${label}`);
					if (Math.abs(swapped[metric].interval[1] + forward[metric].interval[0]) > 1e-12) violations.push(`${metric} swap upper ${label}`);
				}
			}),
			{numRuns: 150},
		);
		expect(violations).toEqual([]);
	});
});
