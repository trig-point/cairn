import {describe, expect, it} from "vitest";

import type {EvalQuery} from "./inputs.ts";
import type {RerankPool} from "./rerank-pool.ts";
import {parseRerankScores, poolListRun, rerankedRun} from "./rerank-runs.ts";
import {SelectionError} from "./selection-errors.ts";

const HASH = "0".repeat(64);
const chunk = (name: string, cosine: number) => ({name, sha256: HASH, cosine});

const POOL: RerankPool = {
	schemaVersion: 1,
	createdAt: "2026-10-08T00:00:00.000Z",
	corpusManifestDigest: "sha256:corpus",
	queriesDigest: "sha256:dev",
	depth: 100,
	semantic: {engine: "sem", adapter: "adapter", adapterDigest: "sha256:adapter", set: "chunks-256", dimension: 8},
	keyword: {engine: "fts5-keyword"},
	queries: [
		{
			id: "q1",
			query: "first",
			semantic: ["a", "b", "c"],
			keyword: ["c", "d"],
			documents: [
				{doc: "a", chunks: [chunk("a#1", 0.9), chunk("a#2", 0.8)]},
				{doc: "b", chunks: [chunk("b#1", 0.7)]},
				{doc: "c", chunks: [chunk("c#1", 0.6)]},
				{doc: "d", chunks: [chunk("d#1", 0.1)]},
			],
		},
	],
};
const QUERIES: EvalQuery[] = [{id: "q1", query: "first", split: "dev", tags: []}];

const scoreLine = (queryId: string, name: string, score: unknown) => JSON.stringify({queryId, chunk: name, score});
const SCORES = [scoreLine("q1", "a#1", 0.2), scoreLine("q1", "a#2", 0.9), scoreLine("q1", "b#1", 0.5), scoreLine("q1", "c#1", 0.9), scoreLine("q1", "d#1", 0.95)].join("\n");

function refusal(action: () => unknown): string {
	try {
		action();
	} catch (error) {
		if (error instanceof SelectionError) return error.message;
		throw error;
	}
	return "no refusal";
}

describe("poolListRun", () => {
	it("keeps the semantic first stage in pool order, with each query's split from the query set", () => {
		const run = poolListRun(POOL, QUERIES, "semantic", "pool.json");
		expect(run.queries).toEqual([{id: "q1", split: "dev", ranking: ["a", "b", "c"]}]);
		expect(run.engine).toBe("sem");
		expect(run.corpusDigest).toBe("sha256:corpus");
		expect(run.labelDigest).toBeNull();
	});

	it("fuses with RRF k 60: c is in both legs, and the b-d tie at 1/62 breaks by path", () => {
		const run = poolListRun(POOL, QUERIES, "fused", "pool.json");
		expect(run.queries[0].ranking).toEqual(["c", "a", "b", "d"]);
		expect(run.engine).toBe("sem+fts5-keyword");
	});

});

describe("rerankedRun", () => {
	it("orders documents by their best chunk's score, not their first chunk's", () => {
		const run = rerankedRun(POOL, QUERIES, "reranker", parseRerankScores(SCORES, "s"), "s");
		expect(run.queries[0].ranking).toEqual(["d", "a", "c", "b"]);
		expect(run.engine).toBe("reranker over sem+fts5-keyword");
	});

	it("refuses a pooled chunk without a score", () => {
		const partial = parseRerankScores(SCORES.split("\n").slice(0, 4).join("\n"), "s");
		expect(refusal(() => rerankedRun(POOL, QUERIES, "reranker", partial, "s"))).toMatch(/^CHUNK_TEXT_MISMATCH: no reranker score for d#1/);
	});
});
