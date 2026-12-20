/*
 * Kappa against a brute-force reference written another way: agreement weights over a full 3 by 3
 * count matrix, (po - pe) / (1 - pe), instead of disagreement averaged over the pairs.
 */
import fc from "fast-check";
import {describe, expect, it} from "vitest";

import {KAPPA_THRESHOLD, linearWeightedKappa, medianOfThree, outlierJudge, pairwiseKappas, type Kappa, type PairwiseKappa} from "./agreement.ts";
import type {Grade} from "./inputs.ts";

const grade = fc.constantFrom<Grade>(0, 1, 2);

function referenceKappa(pairs: readonly (readonly [Grade, Grade])[]): number {
	const counts = [0, 1, 2].map(() => [0, 0, 0]);
	for (const [first, second] of pairs) counts[first][second] += 1;
	const total = pairs.length;
	const rows = counts.map((row) => row.reduce((sum, cell) => sum + cell, 0) / total);
	const columns = [0, 1, 2].map((column) => counts.reduce((sum, row) => sum + row[column], 0) / total);
	let observedAgreement = 0;
	let chanceAgreement = 0;
	for (let row = 0; row < 3; row++) {
		for (let column = 0; column < 3; column++) {
			const weight = 1 - Math.abs(row - column) / 2;
			observedAgreement += (weight * counts[row][column]) / total;
			chanceAgreement += weight * rows[row] * columns[column];
		}
	}
	return (observedAgreement - chanceAgreement) / (1 - chanceAgreement);
}

function value(kappa: Kappa): number {
	if (!kappa.defined) throw new Error(`kappa undefined: ${kappa.reason}`);
	return kappa.value;
}

describe("linear weighted kappa", () => {
	it("matches the brute-force reference over random grade pairs", () => {
		fc.assert(
			fc.property(fc.array(fc.tuple(grade, grade), {minLength: 1, maxLength: 150}), (pairs) => {
				const kappa = linearWeightedKappa(pairs);
				const firstConstant = new Set(pairs.map(([first]) => first)).size === 1;
				const secondConstant = new Set(pairs.map(([, second]) => second)).size === 1;
				if (firstConstant || secondConstant) {
					expect(kappa).toMatchObject({defined: false, reason: "constant-judge"});
					return;
				}
				expect(value(kappa)).toBeCloseTo(referenceKappa(pairs), 10);
			}),
		);
	});

	it("is 1 for perfect agreement and a worked value for a known table", () => {
		expect(value(linearWeightedKappa([[0, 0], [1, 1], [2, 2]]))).toBe(1);
		// Observed disagreement (0.5 + 0.5) / 4 = 0.25; expected from margins (0.5, 0.25, 0.25) on both sides = 0.4375.
		expect(value(linearWeightedKappa([[0, 0], [0, 1], [1, 0], [2, 2]].map(([first, second]) => [first as Grade, second as Grade])))).toBeCloseTo(1 - 0.25 / 0.4375, 10);
	});

	it("is undefined by name when a judge gives one grade to every pair, or there are no pairs", () => {
		expect(linearWeightedKappa([[0, 0], [0, 1], [0, 2]])).toStrictEqual({defined: false, reason: "constant-judge", constantJudges: ["first"], pairs: 3});
		expect(linearWeightedKappa([[0, 1], [2, 1]])).toStrictEqual({defined: false, reason: "constant-judge", constantJudges: ["second"], pairs: 2});
		expect(linearWeightedKappa([[1, 1], [1, 1]])).toMatchObject({defined: false, constantJudges: ["first", "second"]});
		expect(linearWeightedKappa([])).toStrictEqual({defined: false, reason: "no-pairs", constantJudges: [], pairs: 0});
	});
});

describe("the median of three", () => {
	it("is always 0, 1 or 2 and is the middle sorted grade", () => {
		fc.assert(
			fc.property(grade, grade, grade, (first, second, third) => {
				const median = medianOfThree([first, second, third]);
				expect([0, 1, 2]).toContain(median);
				const atOrBelow = [first, second, third].filter((candidate) => candidate <= median).length;
				const atOrAbove = [first, second, third].filter((candidate) => candidate >= median).length;
				expect(atOrBelow >= 2 && atOrAbove >= 2).toBe(true);
			}),
		);
		expect(medianOfThree([2, 0, 1])).toBe(1);
		expect(medianOfThree([2, 0, 0])).toBe(0);
		expect(medianOfThree([2, 2, 0])).toBe(2);
	});
});

describe("the pairwise table and the outlier", () => {
	const entry = (left: string, right: string, kappa: number | null): PairwiseKappa => ({
		judges: [left, right],
		kappa: kappa === null ? {defined: false, reason: "constant-judge", constantJudges: ["first"], pairs: 3} : {defined: true, value: kappa, pairs: 3},
		agreement: 0,
	});

	it("computes every judge pair over the shared order", () => {
		const table = pairwiseKappas(
			new Map<string, Grade[]>([
				["claude", [0, 1, 2, 2]],
				["codex", [0, 1, 2, 1]],
				["grok", [0, 1, 2, 2]],
			]),
		);
		expect(table.map((row) => row.judges)).toStrictEqual([
			["claude", "codex"],
			["claude", "grok"],
			["codex", "grok"],
		]);
		expect(table[1]).toMatchObject({kappa: {defined: true, value: 1}, agreement: 1});
		expect(table[0].agreement).toBe(0.75);
		expect(() => pairwiseKappas(new Map<string, Grade[]>([["a", [0]], ["b", []]]))).toThrow(RangeError);
	});

	it("names the one judge below the bar against both others while the third pair passes", () => {
		expect(outlierJudge([entry("claude", "codex", 0.7), entry("claude", "grok", 0.4), entry("codex", "grok", 0.5)], KAPPA_THRESHOLD)).toBe("grok");
		expect(outlierJudge([entry("claude", "codex", 0.7), entry("claude", "grok", null), entry("codex", "grok", 0.5)], KAPPA_THRESHOLD)).toBe("grok");
		expect(outlierJudge([entry("claude", "codex", 0.5), entry("claude", "grok", 0.4), entry("codex", "grok", 0.5)], KAPPA_THRESHOLD)).toBeNull();
		expect(outlierJudge([entry("claude", "codex", 0.7), entry("claude", "grok", 0.65), entry("codex", "grok", 0.5)], KAPPA_THRESHOLD)).toBeNull();
	});

});
