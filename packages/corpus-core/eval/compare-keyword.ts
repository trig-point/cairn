#!/usr/bin/env node
/*
 * Keyword-only comparison of two saved runs on one split, every slice on its own line (CAI-2381).
 * Both runs' saved rankings are rescored against the same labels file, so they share denominators
 * and ideal rankings (design D1). Refuses runs over different corpora or different queries.
 *
 *   pnpm --filter @cairn/corpus-core exec tsx eval/compare-keyword.ts --baseline <run.json> --candidate <run.json> --labels <file> --split test
 */
import {readFile} from "node:fs/promises";
import {parseArgs} from "node:util";

import {requiredArgument} from "./arguments.ts";
import {EvalError} from "./errors.ts";
import {indexLabels, labelDigest, loadLabels, SPLITS, type Split} from "./inputs.ts";
import type {MetricValues} from "./metrics.ts";
import {parseSavedReport, scoreRankings, type RunReport, type SummaryLine} from "./report.ts";

async function loadRun(path: string): Promise<RunReport> {
	return parseSavedReport(await readFile(path, "utf8"), path);
}

function keywordSlices(report: RunReport, split: Split, labels: ReturnType<typeof indexLabels>): SummaryLine[] {
	if (!report.engine.retrievers.includes("keyword")) throw new EvalError("INVALID_RUN_FILE", `${report.engine.name} has no keyword ranking`);
	const queries = report.queries.filter((query) => query.split === split);
	if (queries.length === 0) throw new EvalError("EMPTY_QUERY_SET", `${report.engine.name} has no ${split} queries`);
	return scoreRankings(queries, ["keyword"], labels).summary;
}

function cells(means: MetricValues | null): string[] {
	return means === null ? ["n/a", "n/a", "n/a", "n/a"] : [means.ndcg10, means.cappedRecall10, means.mrr, means.recall50].map((value) => value.toFixed(3));
}

async function main(argv: readonly string[]): Promise<void> {
	const {values} = parseArgs({args: [...argv], options: {baseline: {type: "string"}, candidate: {type: "string"}, labels: {type: "string"}, split: {type: "string", default: "test"}}, strict: true});
	const split = requiredArgument(values, "split");
	if (!(SPLITS as readonly string[]).includes(split)) throw new EvalError("INVALID_ARGUMENTS", `--split must be one of ${SPLITS.join(", ")}`);
	const baseline = await loadRun(requiredArgument(values, "baseline"));
	const candidate = await loadRun(requiredArgument(values, "candidate"));
	if (baseline.pins.corpus.manifestDigest !== candidate.pins.corpus.manifestDigest) {
		throw new EvalError("CORPUS_PIN_MISMATCH", `baseline corpus ${baseline.pins.corpus.manifestDigest}, candidate ${candidate.pins.corpus.manifestDigest}`);
	}
	const ids = (report: RunReport) => report.queries.filter((query) => query.split === split).map((query) => `${query.id}\u0000${query.query}`).sort().join("\n");
	if (ids(baseline) !== ids(candidate)) throw new EvalError("INVALID_RUN_FILE", `the two runs hold different ${split} queries`);
	const labelsPath = requiredArgument(values, "labels");
	const labels = await loadLabels(labelsPath);
	const index = indexLabels(labels);
	const before = keywordSlices(baseline, split as Split, index);
	const after = new Map(keywordSlices(candidate, split as Split, index).map((line) => [line.slice, line]));
	const lines = [
		`Keyword only, ${split} split. Labels ${labelsPath} (${labelDigest(labels)}). Baseline ${baseline.engine.name}, candidate ${candidate.engine.name}. Columns: nDCG@10, capped recall@10, MRR, recall@50.`,
		"",
		`| Slice | Scored | ${baseline.engine.name} nDCG@10 | capped R@10 | MRR | R@50 | ${candidate.engine.name} nDCG@10 | capped R@10 | MRR | R@50 | nDCG@10 change |`,
		"|---|---|---|---|---|---|---|---|---|---|---|",
	];
	for (const line of before) {
		const other = after.get(line.slice);
		if (other === undefined || other.scored !== line.scored) throw new EvalError("INVALID_RUN_FILE", `slice ${line.slice} differs between the runs`);
		const change = line.means === null || other.means === null ? "n/a" : (other.means.ndcg10 - line.means.ndcg10).toFixed(3);
		lines.push(`| ${line.slice} | ${line.scored} | ${cells(line.means).join(" | ")} | ${cells(other.means).join(" | ")} | ${change} |`);
	}
	process.stdout.write(`${lines.join("\n")}\n`);
}

try {
	await main(process.argv.slice(2));
} catch (error) {
	process.stderr.write(`compare failed: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
