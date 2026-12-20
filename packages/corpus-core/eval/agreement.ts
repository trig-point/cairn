/*
 * Judge agreement and the label rule (design D1, judge-prompt-v1): Cohen's kappa with linear weights
 * over grades 0, 1 and 2, and the median of three grades as the label.
 */
import {GRADES, type Grade} from "./inputs.ts";

export type Kappa =
	| {readonly defined: true; readonly value: number; readonly pairs: number}
	/** D1 names this case: a judge gave one grade to every pair, so chance agreement explains everything. */
	| {readonly defined: false; readonly reason: "no-pairs" | "constant-judge"; readonly constantJudges: readonly ("first" | "second")[]; readonly pairs: number};

/** Disagreement weight: one grade apart costs half of two apart. */
function disagreement(left: Grade, right: Grade): number {
	return Math.abs(left - right) / 2;
}

export function linearWeightedKappa(pairs: readonly (readonly [Grade, Grade])[]): Kappa {
	if (pairs.length === 0) return {defined: false, reason: "no-pairs", constantJudges: [], pairs: 0};
	const constantJudges: ("first" | "second")[] = [];
	if (new Set(pairs.map(([first]) => first)).size === 1) constantJudges.push("first");
	if (new Set(pairs.map(([, second]) => second)).size === 1) constantJudges.push("second");
	if (constantJudges.length > 0) return {defined: false, reason: "constant-judge", constantJudges, pairs: pairs.length};
	const firstMargin = GRADES.map((grade) => pairs.filter(([first]) => first === grade).length / pairs.length);
	const secondMargin = GRADES.map((grade) => pairs.filter(([, second]) => second === grade).length / pairs.length);
	const observed = pairs.reduce((total, [first, second]) => total + disagreement(first, second), 0) / pairs.length;
	let expected = 0;
	for (const first of GRADES) {
		for (const second of GRADES) expected += firstMargin[first] * secondMargin[second] * disagreement(first, second);
	}
	return {defined: true, value: 1 - observed / expected, pairs: pairs.length};
}

/** The middle of the three sorted grades, so a label is always 0, 1 or 2. */
export function medianOfThree(grades: readonly [Grade, Grade, Grade]): Grade {
	return [...grades].sort((left, right) => left - right)[1];
}

export function gradeDistribution(grades: readonly Grade[]): Record<`${Grade}`, number> {
	return {"0": grades.filter((grade) => grade === 0).length, "1": grades.filter((grade) => grade === 1).length, "2": grades.filter((grade) => grade === 2).length};
}

export interface PairwiseKappa {
	readonly judges: readonly [string, string];
	readonly kappa: Kappa;
	/** Exact agreement, for reading beside kappa. */
	readonly agreement: number;
}

/** Every unordered pair of judges over the same graded pairs; `grades` maps judge to grades in one shared order. */
export function pairwiseKappas(grades: ReadonlyMap<string, readonly Grade[]>): PairwiseKappa[] {
	const judges = [...grades.keys()];
	const table: PairwiseKappa[] = [];
	for (let left = 0; left < judges.length; left++) {
		for (let right = left + 1; right < judges.length; right++) {
			const leftGrades = grades.get(judges[left]) ?? [];
			const rightGrades = grades.get(judges[right]) ?? [];
			if (leftGrades.length !== rightGrades.length) throw new RangeError(`${judges[left]} and ${judges[right]} graded different numbers of pairs`);
			const pairs = leftGrades.map((grade, index): [Grade, Grade] => [grade, rightGrades[index]]);
			const agreed = pairs.filter(([first, second]) => first === second).length;
			table.push({judges: [judges[left], judges[right]], kappa: linearWeightedKappa(pairs), agreement: pairs.length === 0 ? 0 : agreed / pairs.length});
		}
	}
	return table;
}

/** D1's outlier: the one judge below the bar against every other judge. With three judges, a second such judge means no outlier. */
export function outlierJudge(table: readonly PairwiseKappa[], threshold: number): string | null {
	const passes = (entry: PairwiseKappa) => entry.kappa.defined && entry.kappa.value >= threshold;
	const judges = [...new Set(table.flatMap((entry) => entry.judges))];
	const outliers = judges.filter((judge) => {
		const own = table.filter((entry) => entry.judges.includes(judge));
		return own.length > 0 && own.every((entry) => !passes(entry));
	});
	return outliers.length === 1 ? outliers[0] : null;
}

/** D1's bar for every pair of judges on the 120-pair overlap. */
export const KAPPA_THRESHOLD = 0.6;
