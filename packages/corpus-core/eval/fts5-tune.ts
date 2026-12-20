#!/usr/bin/env node
/*
 * Dev-split grid over the FTS5 keyword engine's `fts_text` column weights, the inner RRF k and the
 * `fts_exact` leg's weight in that fusion (CAI-2381, design D1 and D6; D1 makes leg weights a dev
 * choice, and weight 1 is plain RRF). The index is built once; each query is ranked once per column
 * weight setting and the two tables' document lists are re-fused for each k and leg weight. Refuses
 * any split but dev, because choices are made on dev only.
 *
 *   pnpm --filter @cairn/corpus-core exec tsx eval/fts5-tune.ts --corpus <root> --queries <file> --labels <file> --out <file.json>
 */
import {existsSync} from "node:fs";
import {writeFile} from "node:fs/promises";
import {parseArgs} from "node:util";

import {DEFAULT_KEYWORD_SETTINGS, fuseDocumentLists, type KeywordColumnWeights, type KeywordHit} from "../src/search-keyword.ts";

import {requiredArgument} from "./arguments.ts";
import {EvalError} from "./errors.ts";
import {openFts5Index} from "./fts5-engine.ts";
import {assertLabelsKnown, indexLabels, labelDigest, loadLabels, loadQuerySet, querySetDigest, selectSplit} from "./inputs.ts";
import type {MetricValues} from "./metrics.ts";
import {scoreRankings} from "./report.ts";

const SAVED_DEPTH = 50;

export const WEIGHT_GRID = {title: [1, 3, 6], meta: [1, 2, 4], headings: [1, 1.5, 3], body: [1]} as const;
export const RRF_K_GRID = [10, 30, 60] as const;
export const EXACT_WEIGHT_GRID = [0.25, 0.5, 0.75, 1] as const;

export interface GridRow {
	weights: KeywordColumnWeights;
	rrfK: number;
	exactWeight: number;
	scored: number;
	means: MetricValues;
}

export function weightSettings(): KeywordColumnWeights[] {
	const settings: KeywordColumnWeights[] = [];
	for (const title of WEIGHT_GRID.title) {
		for (const meta of WEIGHT_GRID.meta) {
			for (const headings of WEIGHT_GRID.headings) {
				for (const body of WEIGHT_GRID.body) settings.push({title, meta, headings, body});
			}
		}
	}
	return settings;
}

/** Each table's own document list, recovered from the fused hits' per-table ranks. */
export function legLists(hits: readonly KeywordHit[]): {text: string[]; exact: string[]} {
	const leg = (pick: (hit: KeywordHit) => number | null) =>
		hits
			.filter((hit) => pick(hit) !== null)
			.sort((left, right) => (pick(left) ?? 0) - (pick(right) ?? 0))
			.map((hit) => hit.path);
	return {text: leg((hit) => hit.textRank), exact: leg((hit) => hit.exactRank)};
}

/** Best dev nDCG@10; ties go to capped recall@10, then plain RRF (exact weight 1), D6's starting weights and the larger k. */
export function chooseRow(rows: readonly GridRow[]): GridRow {
	const isDefault = (row: GridRow) => JSON.stringify(row.weights) === JSON.stringify(DEFAULT_KEYWORD_SETTINGS.weights);
	const sorted = [...rows].sort(
		(left, right) =>
			right.means.ndcg10 - left.means.ndcg10 ||
			right.means.cappedRecall10 - left.means.cappedRecall10 ||
			Number(right.exactWeight === 1) - Number(left.exactWeight === 1) ||
			Number(isDefault(right)) - Number(isDefault(left)) ||
			right.rrfK - left.rrfK,
	);
	const best = sorted[0];
	if (best === undefined) throw new EvalError("EMPTY_INDEX", "the grid produced no rows");
	return best;
}

async function main(argv: readonly string[]): Promise<void> {
	const {values} = parseArgs({
		args: [...argv],
		options: {corpus: {type: "string"}, queries: {type: "string"}, labels: {type: "string"}, out: {type: "string"}, split: {type: "string", default: "dev"}, granularity: {type: "string", default: "best-chunk"}},
		strict: true,
	});
	if (values.split !== "dev") throw new EvalError("INVALID_ARGUMENTS", "the grid runs on the dev split only (design D1)");
	const granularity = values.granularity;
	if (granularity !== "best-chunk" && granularity !== "whole-document") throw new EvalError("INVALID_ARGUMENTS", "--granularity must be best-chunk or whole-document");
	const corpusRoot = requiredArgument(values, "corpus");
	const queriesPath = requiredArgument(values, "queries");
	const labelsPath = requiredArgument(values, "labels");
	const out = requiredArgument(values, "out");
	if (existsSync(out)) throw new EvalError("OUTPUT_EXISTS", `${out} exists`);

	const allQueries = await loadQuerySet(queriesPath);
	const queries = selectSplit(allQueries, "dev");
	const labels = await loadLabels(labelsPath);
	assertLabelsKnown(labels, allQueries.map((query) => query.id), labelsPath);
	const labelIndex = indexLabels(labels);

	const {index, close} = await openFts5Index(corpusRoot, granularity);
	try {
		const rows: GridRow[] = [];
		const started = performance.now();
		for (const weights of weightSettings()) {
			const legs = new Map(queries.map((query) => [query.id, legLists(index.reader.keywordSearch(index.generationId, query.query, {...DEFAULT_KEYWORD_SETTINGS, weights}))]));
			for (const rrfK of RRF_K_GRID) {
				for (const exactWeight of EXACT_WEIGHT_GRID) {
					const ranked = queries.map((query) => {
						const lists = legs.get(query.id) ?? {text: [], exact: []};
						const fused = fuseDocumentLists(lists.text, lists.exact, {rrfK, exactWeight});
						return {...query, rankings: {keyword: fused.slice(0, SAVED_DEPTH).map((hit) => hit.path)}};
					});
					const all = scoreRankings(ranked, ["keyword"], labelIndex).summary.find((line) => line.slice === "all");
					if (all?.means === null || all === undefined) throw new EvalError("EMPTY_INDEX", "no dev query could be scored");
					rows.push({weights, rrfK, exactWeight, scored: all.scored, means: all.means});
				}
			}
		}
		const chosen = chooseRow(rows);
		const result = {
			createdAt: new Date().toISOString(),
			split: "dev",
			granularity,
			queries: {source: queriesPath, digest: querySetDigest(queries, "dev"), count: queries.length},
			labels: {source: labelsPath, digest: labelDigest(labels), count: labels.length},
			index: index.stats,
			depthPerTable: DEFAULT_KEYWORD_SETTINGS.depth,
			grid: {weights: WEIGHT_GRID, rrfK: RRF_K_GRID, exactWeight: EXACT_WEIGHT_GRID},
			gridMs: performance.now() - started,
			chosen,
			rows: [...rows].sort((left, right) => right.means.ndcg10 - left.means.ndcg10),
		};
		await writeFile(out, `${JSON.stringify(result, null, "\t")}\n`, {flag: "wx"});
		process.stdout.write(`${rows.length} settings over ${queries.length} dev queries; chosen ${JSON.stringify(chosen)}\n${out}\n`);
	} finally {
		close();
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	try {
		await main(process.argv.slice(2));
	} catch (error) {
		process.stderr.write(`fts5 tune failed: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
