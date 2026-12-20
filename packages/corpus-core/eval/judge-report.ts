/*
 * What the stored grades and the call log say: the agreement table over a set of pairs, the labels
 * as the median of three, and per-seat call timing, failures and token use for the projection.
 */
import {gradeDistribution, KAPPA_THRESHOLD, medianOfThree, outlierJudge, pairwiseKappas, type PairwiseKappa} from "./agreement.ts";
import {EvalError} from "./errors.ts";
import {byCodeUnits, type Grade} from "./inputs.ts";
import type {CallEvent, SeatName, StoredGrade} from "./judge.ts";
import {percentile} from "./mcp.ts";

interface PairRef {
	readonly queryId: string;
	readonly doc: string;
}

/** Each judge's grades in the order of `pairs`; a pair any judge has not graded refuses, so kappa never runs on a quiet subset. */
export function alignedGrades(pairs: readonly PairRef[], grades: readonly StoredGrade[], judges: readonly SeatName[], promptVersion: string): Map<SeatName, Grade[]> {
	const byKey = new Map<string, Grade>();
	for (const grade of grades) {
		if (grade.prompt_version === promptVersion) byKey.set(JSON.stringify([grade.query_id, grade.doc, grade.judge]), grade.grade);
	}
	const aligned = new Map<SeatName, Grade[]>();
	const missing: string[] = [];
	for (const judge of judges) {
		aligned.set(
			judge,
			pairs.map((pair) => {
				const grade = byKey.get(JSON.stringify([pair.queryId, pair.doc, judge]));
				if (grade === undefined) {
					missing.push(`${judge} ${pair.queryId} ${pair.doc}`);
					return 0;
				}
				return grade;
			}),
		);
	}
	if (missing.length > 0) {
		throw new EvalError("MISSING_GRADE", `${missing.length} grades under prompt ${promptVersion} are missing, first: ${missing.slice(0, 5).join("; ")}`);
	}
	return aligned;
}

export interface AgreementReport {
	readonly pairs: number;
	readonly promptVersion: string;
	readonly threshold: number;
	readonly table: readonly PairwiseKappa[];
	readonly distributions: Readonly<Record<string, Record<string, number>>>;
	readonly everyPairPasses: boolean;
	/** D1's outlier, when exactly one judge falls short against both others. */
	readonly outlier: string | null;
}

export function agreementReport(pairs: readonly PairRef[], grades: readonly StoredGrade[], judges: readonly SeatName[], promptVersion: string): AgreementReport {
	const aligned = alignedGrades(pairs, grades, judges, promptVersion);
	const table = pairwiseKappas(aligned);
	return {
		pairs: pairs.length,
		promptVersion,
		threshold: KAPPA_THRESHOLD,
		table,
		distributions: Object.fromEntries([...aligned].map(([judge, judged]) => [judge, gradeDistribution(judged)])),
		everyPairPasses: table.every((entry) => entry.kappa.defined && entry.kappa.value >= KAPPA_THRESHOLD),
		outlier: outlierJudge(table, KAPPA_THRESHOLD),
	};
}

export interface LabelLine {
	readonly query_id: string;
	readonly doc: string;
	readonly grade: Grade;
	readonly judges?: readonly SeatName[];
}

/** The label is the median of the three judges' grades (D1); every pair must have all three. */
export function medianLabels(pairs: readonly PairRef[], grades: readonly StoredGrade[], judges: readonly [SeatName, SeatName, SeatName], promptVersion: string): LabelLine[] {
	const aligned = alignedGrades(pairs, grades, judges, promptVersion);
	const [first, second, third] = judges.map((judge) => aligned.get(judge) ?? []);
	return pairs
		.map((pair, index) => ({query_id: pair.queryId, doc: pair.doc, grade: medianOfThree([first[index], second[index], third[index]])}))
		.sort((left, right) => byCodeUnits(left.query_id, right.query_id) || byCodeUnits(left.doc, right.doc));
}

const pairKey = (judge: string, queryId: string, doc: string) => JSON.stringify([judge, queryId, doc]);

function gradeLookup(grades: readonly StoredGrade[], promptVersion: string): (judge: SeatName, pair: PairRef) => Grade | undefined {
	const byKey = new Map<string, Grade>();
	for (const grade of grades) {
		if (grade.prompt_version === promptVersion) byKey.set(pairKey(grade.judge, grade.query_id, grade.doc), grade.grade);
	}
	return (judge, pair) => byKey.get(pairKey(judge, pair.queryId, pair.doc));
}

/** Pairs a judge has no grade for although its calls for them ran out of attempts or were refused as too long. */
export function lostPairs(events: readonly CallEvent[], maxAttempts: number): Set<string> {
	const lost = new Set<string>();
	for (const event of events) {
		if (event.outcome !== "graded" && (event.attempt >= maxAttempts || event.outcome === "too-long")) lost.add(pairKey(event.judge, event.query_id, event.doc));
	}
	return lost;
}

/**
 * The pairs the third judge must grade: the two primary judges both graded the pair and disagree, or
 * one of them lost it. Where the two agree the median of three is already fixed, so a third grade
 * there changes nothing.
 */
export function tieBreakPairs<Pair extends PairRef>(pairs: readonly Pair[], grades: readonly StoredGrade[], primaries: readonly [SeatName, SeatName], promptVersion: string, lost: ReadonlySet<string>): Pair[] {
	const grade = gradeLookup(grades, promptVersion);
	return pairs.filter((pair) => {
		const [first, second] = primaries.map((judge) => grade(judge, pair));
		if (first !== undefined && second !== undefined) return first !== second;
		const isLost = (judge: SeatName, value: Grade | undefined) => value === undefined && lost.has(pairKey(judge, pair.queryId, pair.doc));
		return isLost(primaries[0], first) || isLost(primaries[1], second);
	});
}

export interface TieBreakCounts {
	readonly labels: number;
	/** Both primary judges graded the pair and agreed. */
	readonly agreed: number;
	/** Both primaries graded it and disagreed; the third judge's grade set the median. */
	readonly decidedByThird: number;
	/** A primary judge has no grade; the label is the agreed grade of the two present, or the median of three. */
	readonly anyMissing: number;
}

/**
 * Labels under D1 with a tie-breaker: where the two primary judges agree, their grade is the label
 * (the median of three whatever the third says); otherwise the third judge's grade joins and the label
 * is the median of three, or the agreed grade of the two present when a primary lost the pair. A pair
 * left with fewer than two grades, or two that disagree, gets no label and refuses the run by name.
 */
export function tieBreakLabels(pairs: readonly PairRef[], grades: readonly StoredGrade[], judges: readonly [SeatName, SeatName, SeatName], promptVersion: string): {labels: LabelLine[]; counts: TieBreakCounts} {
	const grade = gradeLookup(grades, promptVersion);
	const labels: LabelLine[] = [];
	const undecided: string[] = [];
	let agreed = 0;
	let decidedByThird = 0;
	let anyMissing = 0;
	for (const pair of pairs) {
		const [first, second, third] = judges.map((judge) => grade(judge, pair));
		const label = (value: Grade, by: readonly SeatName[]) => labels.push({query_id: pair.queryId, doc: pair.doc, grade: value, judges: by});
		if (first !== undefined && second !== undefined && first === second) {
			label(first, [judges[0], judges[1]]);
			agreed++;
			continue;
		}
		if (first !== undefined && second !== undefined && third !== undefined) {
			label(medianOfThree([first, second, third]), judges);
			decidedByThird++;
			continue;
		}
		const present = judges.flatMap((judge, index) => {
			const value = [first, second, third][index];
			return value === undefined ? [] : [{judge, value}];
		});
		if ((first === undefined || second === undefined) && present.length === 2 && present[0].value === present[1].value) {
			label(present[0].value, present.map((entry) => entry.judge));
			anyMissing++;
			continue;
		}
		undecided.push(`${pair.queryId} ${pair.doc} (${judges.map((judge, index) => `${judge} ${String([first, second, third][index] ?? "none")}`).join(", ")})`);
	}
	if (undecided.length > 0) {
		throw new EvalError("LABEL_UNDECIDED", `${undecided.length} pairs have no label, first: ${undecided.slice(0, 5).join("; ")}`);
	}
	labels.sort((left, right) => byCodeUnits(left.query_id, right.query_id) || byCodeUnits(left.doc, right.doc));
	return {labels, counts: {labels: labels.length, agreed, decidedByThird, anyMissing}};
}

export interface SeatCallStats {
	readonly calls: number;
	readonly graded: number;
	readonly outcomes: Readonly<Record<string, number>>;
	/** Pairs that needed more than one call before a grade was stored. */
	readonly retriedPairs: number;
	readonly gradedMs: {readonly median: number; readonly p95: number; readonly max: number} | null;
	readonly tokensPerGradedCall: {readonly median: number; readonly mean: number; readonly calls: number} | null;
	readonly tokensAllCalls: number;
	readonly toolCalls: number;
	readonly rateLimited: number;
}

export function summarizeCalls(events: readonly CallEvent[]): Record<string, SeatCallStats> {
	const seats = [...new Set(events.map((event) => event.judge))].sort(byCodeUnits);
	return Object.fromEntries(
		seats.map((seat) => {
			const own = events.filter((event) => event.judge === seat);
			const graded = own.filter((event) => event.outcome === "graded");
			const outcomeCounts = new Map<string, number>();
			for (const event of own) outcomeCounts.set(event.outcome, (outcomeCounts.get(event.outcome) ?? 0) + 1);
			const outcomes = Object.fromEntries(outcomeCounts);
			const times = graded.map((event) => event.elapsed_ms);
			const tokens = graded.flatMap((event) => (event.usage === null ? [] : [event.usage.total]));
			const stats: SeatCallStats = {
				calls: own.length,
				graded: graded.length,
				outcomes,
				retriedPairs: graded.filter((event) => event.attempt > 1).length,
				gradedMs: times.length === 0 ? null : {median: percentile(times, 50), p95: percentile(times, 95), max: Math.max(...times)},
				tokensPerGradedCall: tokens.length === 0 ? null : {median: percentile(tokens, 50), mean: tokens.reduce((total, count) => total + count, 0) / tokens.length, calls: tokens.length},
				tokensAllCalls: own.reduce((total, event) => total + (event.usage?.total ?? 0), 0),
				toolCalls: own.reduce((total, event) => total + event.tool_calls, 0),
				rateLimited: outcomeCounts.get("rate-limit") ?? 0,
			};
			return [seat, stats];
		}),
	);
}
