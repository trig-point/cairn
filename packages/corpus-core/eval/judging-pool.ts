/*
 * Task 2.5's judging pool: the unlabeled dev top 10 of every paired run a comparison will read
 * (keyword engines, fused lines, reranked lists). Only dev queries are pooled, so no test-split pair
 * is ever judged; runs pinned to different corpora or other query text, or two runs with one name, are refused.
 */
import {collectUnjudged} from "./bakeoff-unjudged.ts";
import type {PairedRun} from "./compare-paired.ts";
import {querySetDigest, selectSplit, type EvalQuery, type LabelRow} from "./inputs.ts";
import type {Pool} from "./pool.ts";
import {SelectionError} from "./selection-errors.ts";

export function runName(run: PairedRun): string {
	return `${run.engine}/${run.retriever}`;
}

export function unjudgedFromRuns(queries: readonly EvalQuery[], runs: readonly PairedRun[], labels: readonly LabelRow[], createdAt: string): Pool | null {
	if (runs.length === 0) throw new SelectionError("NOTHING_TO_COMPARE", "the judging pool needs at least one run");
	const corpus = runs[0].corpusDigest;
	const dev = selectSplit(queries, "dev");
	const devDigest = querySetDigest(dev, "dev");
	const byName = new Map<string, PairedRun>();
	for (const run of runs) {
		if (run.corpusDigest !== corpus) throw new SelectionError("CORPUS_PIN_MISMATCH", `${run.source} is pinned to ${run.corpusDigest}, ${runs[0].source} to ${corpus}`);
		if (run.queryDigest !== devDigest) throw new SelectionError("QUERY_DIGEST_MISMATCH", `${run.source} ran queries ${run.queryDigest}; the dev queries given are ${devDigest}`);
		const name = runName(run);
		if (byName.has(name)) throw new SelectionError("INVALID_ARGUMENTS", `${byName.get(name)?.source} and ${run.source} are both ${name}`);
		byName.set(name, run);
	}
	return collectUnjudged({
		queries: dev,
		sources: [...byName].map(([name, run]) => ({name, rankings: new Map(run.queries.map((query) => [query.id, query.ranking]))})),
		labels,
		corpusManifestDigest: corpus,
		queriesDigest: devDigest,
		reportFor: (name) => byName.get(name)?.source ?? name,
		createdAt,
	});
}
