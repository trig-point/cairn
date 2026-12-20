/*
 * The paired comparison behind D1's selection rule (task 2.5). Two runs on the dev split are paired
 * by query id, each query's nDCG@10 and capped recall@10 are scored with the harness's own metric
 * functions, and the mean gain gets a 95 percent percentile interval from paired bootstrap
 * resamples over the query ids. One draw of query ids feeds both metrics.
 *
 * It refuses to compare when the runs do not pair exactly, rest on different pins or
 * label sets, or rank an unjudged document in the top 10: the metrics count an unjudged document as
 * grade 0, so an unjudged hit would quietly lower a score.
 */
import {readFile} from "node:fs/promises";

import type {RetrieverName} from "./engine-types.ts";
import {byCodeUnits, indexLabels, labelDigest, type LabelRow, type Split} from "./inputs.ts";
import {cappedRecallAt, ndcgAt, NDCG_DEPTH, RECALL_DEPTH} from "./metrics.ts";
import {parseSavedReport} from "./report.ts";
import {SelectionError} from "./selection-errors.ts";

export const DEFAULT_RESAMPLES = 10_000;
export const CONFIDENCE = 0.95;

export interface PairedQuery {
	readonly id: string;
	readonly split: Split;
	readonly ranking: readonly string[];
}

/** One retriever's rankings from one saved run, with the pins it was scored under. */
export interface PairedRun {
	readonly source: string;
	readonly engine: string;
	readonly retriever: RetrieverName;
	readonly corpusDigest: string;
	readonly queryDigest: string;
	/** Null when the run was saved without labels. */
	readonly labelDigest: string | null;
	readonly queries: readonly PairedQuery[];
}

export interface CompareOptions {
	readonly resamples: number;
	/** An unsigned 32-bit integer; the same seed draws the same resamples. */
	readonly seed: number;
}

export interface MetricGain {
	readonly baselineMean: number;
	readonly challengerMean: number;
	/** Mean over queries of challenger minus baseline. */
	readonly meanGain: number;
	readonly interval: readonly [number, number];
}

export interface PairedComparison {
	readonly baseline: {readonly source: string; readonly engine: string; readonly retriever: RetrieverName};
	readonly challenger: {readonly source: string; readonly engine: string; readonly retriever: RetrieverName};
	readonly pins: {readonly corpus: string; readonly queries: string; readonly labels: string};
	readonly queries: number;
	/** Judged queries with no relevant document: neither metric is defined, so both runs drop them. */
	readonly noRelevantExcluded: number;
	readonly resamples: number;
	readonly seed: number;
	readonly percentile: {readonly method: "sorted-resample-means"; readonly confidence: number; readonly lowerIndex: number; readonly upperIndex: number};
	readonly ndcg10: MetricGain;
	readonly cappedRecall10: MetricGain;
}

/** mulberry32: a small seeded generator, so an interval is reproducible from its recorded seed. */
export function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = state;
		mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
	};
}

/**
 * Symmetric indices into the sorted resample means, so swapping the two runs mirrors the interval
 * exactly. At 10,000 resamples they are 250 and 9,749, which bracket 9,500 means.
 */
export function percentileIndices(resamples: number, confidence: number = CONFIDENCE): {lowerIndex: number; upperIndex: number} {
	const lowerIndex = Math.round(((1 - confidence) / 2) * resamples);
	return {lowerIndex, upperIndex: resamples - 1 - lowerIndex};
}

function byId(run: PairedRun): Map<string, PairedQuery> {
	const queries = new Map<string, PairedQuery>();
	for (const query of run.queries) {
		if (queries.has(query.id)) throw new SelectionError("DUPLICATE_QUERY", `${run.source} lists ${query.id} twice`);
		if (query.split !== "dev") throw new SelectionError("NOT_DEV_SPLIT", `${run.source} holds ${query.id} from the ${query.split} split; choices are made on dev only`);
		queries.set(query.id, query);
	}
	return queries;
}

function assertSameQueries(baseline: Map<string, PairedQuery>, challenger: Map<string, PairedQuery>, sources: readonly [string, string]): string[] {
	const missingFromChallenger = [...baseline.keys()].filter((id) => !challenger.has(id));
	const missingFromBaseline = [...challenger.keys()].filter((id) => !baseline.has(id));
	if (missingFromChallenger.length > 0 || missingFromBaseline.length > 0) {
		const first = missingFromChallenger[0] ?? missingFromBaseline[0];
		throw new SelectionError(
			"QUERY_IDS_DIFFER",
			`${missingFromChallenger.length} queries are only in ${sources[0]} and ${missingFromBaseline.length} only in ${sources[1]}, first ${first}`,
		);
	}
	return [...baseline.keys()].sort(byCodeUnits);
}

function assertPins(baseline: PairedRun, challenger: PairedRun, labels: string): void {
	if (baseline.corpusDigest !== challenger.corpusDigest) {
		throw new SelectionError("CORPUS_PIN_MISMATCH", `${baseline.source} ranks corpus ${baseline.corpusDigest}; ${challenger.source} ranks ${challenger.corpusDigest}`);
	}
	if (baseline.queryDigest !== challenger.queryDigest) {
		throw new SelectionError("QUERY_DIGEST_MISMATCH", `${baseline.source} ran queries ${baseline.queryDigest}; ${challenger.source} ran ${challenger.queryDigest}`);
	}
	for (const run of [baseline, challenger]) {
		if (run.labelDigest !== labels) {
			throw new SelectionError("LABEL_DIGEST_MISMATCH", `${run.source} was scored under labels ${run.labelDigest ?? "none"}; this comparison uses ${labels}; rescore both runs against one label set first`);
		}
	}
}

function mean(values: Float64Array): number {
	let sum = 0;
	for (const value of values) sum += value;
	return sum / values.length;
}

function interval(sorted: Float64Array, indices: {lowerIndex: number; upperIndex: number}): readonly [number, number] {
	return [sorted[indices.lowerIndex], sorted[indices.upperIndex]];
}

export function comparePaired(baseline: PairedRun, challenger: PairedRun, labels: readonly LabelRow[], options: CompareOptions): PairedComparison {
	if (!Number.isInteger(options.resamples) || options.resamples < 1) throw new SelectionError("INVALID_ARGUMENTS", `resamples must be a positive integer, not ${options.resamples}`);
	if (!Number.isInteger(options.seed) || options.seed < 0 || options.seed > 0xffffffff) {
		throw new SelectionError("INVALID_ARGUMENTS", `the seed must be an unsigned 32-bit integer, not ${options.seed}`);
	}
	const digest = labelDigest(labels);
	assertPins(baseline, challenger, digest);
	const baselineQueries = byId(baseline);
	const challengerQueries = byId(challenger);
	const ids = assertSameQueries(baselineQueries, challengerQueries, [baseline.source, challenger.source]);
	const judgmentsById = indexLabels(labels);

	const baselineNdcg: number[] = [];
	const challengerNdcg: number[] = [];
	const baselineRecall: number[] = [];
	const challengerRecall: number[] = [];
	let noRelevantExcluded = 0;
	for (const id of ids) {
		const judgments = judgmentsById.get(id) ?? new Map();
		for (const [run, query] of [
			[baseline, baselineQueries.get(id)],
			[challenger, challengerQueries.get(id)],
		] as const) {
			const unjudged = (query?.ranking ?? []).slice(0, NDCG_DEPTH).filter((doc) => !judgments.has(doc));
			if (unjudged.length > 0) {
				throw new SelectionError("UNJUDGED_IN_TOP10", `${run.source} ranks ${unjudged.length} unjudged documents in the top 10 of ${id}, first ${unjudged[0]}; judge them before comparing`);
			}
		}
		const baselineRanking = baselineQueries.get(id)?.ranking ?? [];
		const challengerRanking = challengerQueries.get(id)?.ranking ?? [];
		const ndcgBefore = ndcgAt(baselineRanking, judgments, NDCG_DEPTH);
		const ndcgAfter = ndcgAt(challengerRanking, judgments, NDCG_DEPTH);
		const recallBefore = cappedRecallAt(baselineRanking, judgments, RECALL_DEPTH);
		const recallAfter = cappedRecallAt(challengerRanking, judgments, RECALL_DEPTH);
		if (ndcgBefore === null || ndcgAfter === null || recallBefore === null || recallAfter === null) {
			noRelevantExcluded++;
			continue;
		}
		baselineNdcg.push(ndcgBefore);
		challengerNdcg.push(ndcgAfter);
		baselineRecall.push(recallBefore);
		challengerRecall.push(recallAfter);
	}
	const count = baselineNdcg.length;
	if (count === 0) throw new SelectionError("NOTHING_TO_COMPARE", `no query of ${ids.length} has a relevant document to score`);

	const ndcgGains = Float64Array.from(challengerNdcg, (value, index) => value - baselineNdcg[index]);
	const recallGains = Float64Array.from(challengerRecall, (value, index) => value - baselineRecall[index]);
	const random = seededRandom(options.seed);
	const ndcgMeans = new Float64Array(options.resamples);
	const recallMeans = new Float64Array(options.resamples);
	for (let resample = 0; resample < options.resamples; resample++) {
		let ndcgSum = 0;
		let recallSum = 0;
		for (let draw = 0; draw < count; draw++) {
			const picked = Math.floor(random() * count);
			ndcgSum += ndcgGains[picked];
			recallSum += recallGains[picked];
		}
		ndcgMeans[resample] = ndcgSum / count;
		recallMeans[resample] = recallSum / count;
	}
	ndcgMeans.sort();
	recallMeans.sort();
	const indices = percentileIndices(options.resamples);
	return {
		baseline: {source: baseline.source, engine: baseline.engine, retriever: baseline.retriever},
		challenger: {source: challenger.source, engine: challenger.engine, retriever: challenger.retriever},
		pins: {corpus: baseline.corpusDigest, queries: baseline.queryDigest, labels: digest},
		queries: count,
		noRelevantExcluded,
		resamples: options.resamples,
		seed: options.seed,
		percentile: {method: "sorted-resample-means", confidence: CONFIDENCE, ...indices},
		ndcg10: {
			baselineMean: mean(Float64Array.from(baselineNdcg)),
			challengerMean: mean(Float64Array.from(challengerNdcg)),
			meanGain: mean(ndcgGains),
			interval: interval(ndcgMeans, indices),
		},
		cappedRecall10: {
			baselineMean: mean(Float64Array.from(baselineRecall)),
			challengerMean: mean(Float64Array.from(challengerRecall)),
			meanGain: mean(recallGains),
			interval: interval(recallMeans, indices),
		},
	};
}

/**
 * D1 as the approach gate read it: the nDCG@10 gain's lower bound is above zero, and the capped
 * recall@10 gain's interval does not lie wholly below zero (only a resolved recall loss refuses).
 */
export function challengerWins(comparison: PairedComparison): boolean {
	return comparison.ndcg10.interval[0] > 0 && comparison.cappedRecall10.interval[1] >= 0;
}

/** One retriever's rankings from a saved run or rescore report. A report with several retrievers must name one. */
export function pairedRunFromReport(text: string, source: string, retriever?: RetrieverName): PairedRun {
	const report = parseSavedReport(text, source);
	const retrievers = report.engine.retrievers;
	const chosen = retriever ?? (retrievers.length === 1 ? retrievers[0] : undefined);
	if (chosen === undefined || !retrievers.includes(chosen)) {
		throw new SelectionError("INVALID_ARGUMENTS", `${source} has retrievers ${retrievers.join(", ")}; name one of them`);
	}
	return {
		source,
		engine: report.engine.name,
		retriever: chosen,
		corpusDigest: report.pins.corpus.manifestDigest,
		queryDigest: report.pins.queries.digest,
		labelDigest: report.pins.labels?.digest ?? null,
		queries: report.queries.map((query) => {
			const ranking = query.rankings[chosen];
			// An absent ranking scored as empty would lose every comparison silently.
			if (ranking === undefined) throw new SelectionError("INVALID_ARGUMENTS", `${source}: ${query.id} has no ${chosen} ranking`);
			return {id: query.id, split: query.split, ranking};
		}),
	};
}

export async function loadPairedRun(path: string, retriever?: RetrieverName): Promise<PairedRun> {
	return pairedRunFromReport(await readFile(path, "utf8"), path, retriever);
}
