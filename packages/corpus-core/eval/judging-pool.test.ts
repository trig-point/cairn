import {describe, expect, it} from "vitest";

import type {PairedRun} from "./compare-paired.ts";
import {querySetDigest, selectSplit, type EvalQuery} from "./inputs.ts";
import {unjudgedFromRuns} from "./judging-pool.ts";
import {SelectionError} from "./selection-errors.ts";

const QUERIES: EvalQuery[] = [
	{id: "d1", query: "dev one", split: "dev", tags: []},
	{id: "t1", query: "test one", split: "test", tags: []},
];

const DEV_DIGEST = querySetDigest(selectSplit(QUERIES, "dev"), "dev");

function run(engine: string, rankings: Record<string, string[]>, corpusDigest = "sha256:corpus", queryDigest = DEV_DIGEST): PairedRun {
	return {
		source: `${engine}.json`,
		engine,
		retriever: "keyword",
		corpusDigest,
		queryDigest,
		labelDigest: null,
		queries: Object.entries(rankings).map(([id, ranking]) => ({id, split: id.startsWith("d") ? "dev" : "test", ranking})),
	};
}

function refusal(action: () => unknown): string {
	try {
		action();
	} catch (error) {
		if (error instanceof SelectionError) return error.code;
		throw error;
	}
	return "no refusal";
}

describe("unjudgedFromRuns", () => {
	it("pools each run's unlabeled dev top 10, never a test-split pair, keyed by engine and retriever", () => {
		const pool = unjudgedFromRuns(QUERIES, [run("first", {d1: ["a", "b"], t1: ["x"]}), run("second", {d1: ["b", "c"], t1: ["y"]})], [{queryId: "d1", doc: "a", grade: 2}], "2026-10-08T00:00:00.000Z");
		expect(pool?.pairs.map((pair) => [pair.queryId, pair.doc, pair.ranks])).toEqual([
			["d1", "b", {"first/keyword": 2, "second/keyword": 1}],
			["d1", "c", {"second/keyword": 2}],
		]);
		expect(pool?.sources.map((source) => source.report)).toEqual(["first.json", "second.json"]);
	});

	it("refuses a run made from other query text under the same ids, so no pair is judged against text the run never ranked", () => {
		const reworded = QUERIES.map((query) => (query.id === "d1" ? {...query, query: "dev one, reworded"} : query));
		const stale = run("stale", {d1: ["a"]}, "sha256:corpus", querySetDigest(selectSplit(reworded, "dev"), "dev"));
		expect(refusal(() => unjudgedFromRuns(QUERIES, [run("first", {d1: ["b"]}), stale], [], "now"))).toBe("QUERY_DIGEST_MISMATCH");
		expect(unjudgedFromRuns(QUERIES, [run("first", {d1: ["b"]})], [], "now")?.queriesDigest).toBe(DEV_DIGEST);
	});
});
