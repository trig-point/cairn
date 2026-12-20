import fc from "fast-check";
import {describe, expect, it} from "vitest";

import {medianOfThree} from "./agreement.ts";
import type {Grade} from "./inputs.ts";
import type {SeatName, StoredGrade} from "./judge.ts";
import {agreementReport, alignedGrades, medianLabels, tieBreakLabels, tieBreakPairs} from "./judge-report.ts";

function stored(judge: SeatName, queryId: string, doc: string, grade: Grade, promptVersion = "v1"): StoredGrade {
	return {query_id: queryId, doc, judge, model: "m", prompt_version: promptVersion, prompt_digest: "sha256:x", graded_at: "t", grade, reason: "r", quote: "q", attempts: 1, settings: {}};
}

const PAIRS = [
	{queryId: "q2", doc: "b.md"},
	{queryId: "q1", doc: "a.md"},
	{queryId: "q1", doc: "c.md"},
];

type TestJudge = Extract<SeatName, "claude" | "codex" | "grok">;
const JUDGES: [TestJudge, TestJudge, TestJudge] = ["claude", "codex", "grok"];

function grid(grades: Readonly<Record<TestJudge, readonly Grade[]>>, promptVersion = "v1"): StoredGrade[] {
	return JUDGES.flatMap((judge) => PAIRS.map((pair, index) => stored(judge, pair.queryId, pair.doc, grades[judge][index], promptVersion)));
}

describe("grades aligned across judges", () => {
	it("follows the pair order and refuses by name when any judge lacks a pair", () => {
		const grades = grid({claude: [2, 0, 1], codex: [2, 1, 1], grok: [1, 0, 1]});
		expect(alignedGrades(PAIRS, grades, JUDGES, "v1").get("codex")).toStrictEqual([2, 1, 1]);
		expect(() => alignedGrades(PAIRS, grades.slice(1), JUDGES, "v1")).toThrow(/^MISSING_GRADE: 1 grades .* claude q2 b.md/);
	});

});

describe("the labels", () => {
	it("are the median of three for every pair, sorted by query and document", () => {
		expect(medianLabels(PAIRS, grid({claude: [2, 0, 1], codex: [2, 1, 2], grok: [1, 2, 0]}), JUDGES, "v1")).toStrictEqual([
			{query_id: "q1", doc: "a.md", grade: 1},
			{query_id: "q1", doc: "c.md", grade: 1},
			{query_id: "q2", doc: "b.md", grade: 2},
		]);
	});
});

describe("tie-break labels", () => {
	const TRIO: [SeatName, SeatName, SeatName] = ["sonnet", "codex", "muse"];
	const lostKey = (judge: SeatName, queryId: string, doc: string) => JSON.stringify([judge, queryId, doc]);

	it("sends the third judge only pairs the primaries disagree on, or one of them lost", () => {
		const grades = [stored("sonnet", "q2", "b.md", 2, "v2"), stored("codex", "q2", "b.md", 1, "v2"), stored("sonnet", "q1", "a.md", 0, "v2"), stored("codex", "q1", "a.md", 0, "v2"), stored("sonnet", "q1", "c.md", 1, "v2")];
		const pending = tieBreakPairs(PAIRS, grades, ["sonnet", "codex"], "v2", new Set());
		expect(pending.map((pair) => pair.doc)).toStrictEqual(["b.md"]);
		const withLost = tieBreakPairs(PAIRS, grades, ["sonnet", "codex"], "v2", new Set([lostKey("codex", "q1", "c.md")]));
		expect(withLost.map((pair) => pair.doc)).toStrictEqual(["b.md", "c.md"]);
		expect(tieBreakPairs(PAIRS, grades, ["sonnet", "codex"], "v1", new Set())).toStrictEqual([]);
	});

	it("labels agreed pairs from two judges, disagreements by the median of three, and a lost primary by the two present that agree", () => {
		const grades = [
			stored("sonnet", "q1", "a.md", 1, "v2"),
			stored("codex", "q1", "a.md", 1, "v2"),
			stored("muse", "q1", "a.md", 2, "v2"),
			stored("sonnet", "q2", "b.md", 2, "v2"),
			stored("codex", "q2", "b.md", 0, "v2"),
			stored("muse", "q2", "b.md", 1, "v2"),
			stored("codex", "q1", "c.md", 2, "v2"),
			stored("muse", "q1", "c.md", 2, "v2"),
		];
		expect(tieBreakLabels(PAIRS, grades, TRIO, "v2")).toStrictEqual({
			labels: [
				{query_id: "q1", doc: "a.md", grade: 1, judges: ["sonnet", "codex"]},
				{query_id: "q1", doc: "c.md", grade: 2, judges: ["codex", "muse"]},
				{query_id: "q2", doc: "b.md", grade: 1, judges: ["sonnet", "codex", "muse"]},
			],
			counts: {labels: 3, agreed: 1, decidedByThird: 1, anyMissing: 1},
		});
	});

	it("equals the plain median of three whenever all three judges graded the pair", () => {
		const grade = fc.constantFrom<Grade>(0, 1, 2);
		const violations: string[] = [];
		fc.assert(
			fc.property(fc.tuple(grade, grade, grade), ([first, second, third]) => {
				const grades = [stored("sonnet", "q1", "a.md", first, "v2"), stored("codex", "q1", "a.md", second, "v2"), stored("muse", "q1", "a.md", third, "v2")];
				const label = tieBreakLabels([PAIRS[1]], grades, TRIO, "v2").labels[0];
				if (label.grade !== medianOfThree([first, second, third])) violations.push(`${first},${second},${third} -> ${label.grade}`);
				const expectedJudges = first === second ? 2 : 3;
				if (label.judges?.length !== expectedJudges) violations.push(`${first},${second},${third} judges ${String(label.judges)}`);
			}),
		);
		expect(violations).toStrictEqual([]);
	});
});

describe("the agreement report", () => {
	it("gives the pairwise table, each judge's grade counts, and whether every pair passes", () => {
		const report = agreementReport(PAIRS, grid({claude: [2, 0, 1], codex: [2, 0, 1], grok: [2, 0, 0]}), JUDGES, "v1");
		expect(report.distributions).toStrictEqual({claude: {"0": 1, "1": 1, "2": 1}, codex: {"0": 1, "1": 1, "2": 1}, grok: {"0": 2, "1": 0, "2": 1}});
		expect(report.table[0]).toMatchObject({judges: ["claude", "codex"], kappa: {defined: true, value: 1}});
		expect(report.pairs).toBe(3);
		// claude and grok: disagreement 1/6 observed, 1/2 expected, so kappa 2/3, just over the bar.
		expect(report.table[1].kappa).toMatchObject({defined: true});
		expect((report.table[1].kappa as {value: number}).value).toBeCloseTo(2 / 3, 10);
		expect(report.everyPairPasses).toBe(true);
		expect(agreementReport(PAIRS, grid({claude: [2, 0, 1], codex: [2, 0, 1], grok: [2, 0, 1]}), JUDGES, "v1")).toMatchObject({everyPairPasses: true, outlier: null});
	});

});
